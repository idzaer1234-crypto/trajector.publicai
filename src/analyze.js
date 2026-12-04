/**
 * Trajector session analyzer.
 *
 * Implements the acceptance rules published in the Trajector beta docs
 * (docs.publicai.io/publicai-documentation/publicai-trajector-cli/rewards §2)
 * against a Claude Code JSONL transcript, so a contributor can see exactly
 * which requirement a held session is missing instead of guessing.
 *
 * An accepted session needs ALL of:
 *   · only collected models (claude-fable-5/-5-1/-5-2, claude-opus-5/-5-5)
 *   · reasoning summaries present (thinking blocks recorded)
 *   · at least one CODE file written by Edit/MultiEdit/Write/NotebookEdit,
 *     or by a shell command that writes one (.md/.txt/.csv and friends are
 *     prose/data and do not count)
 *   · >= 2 prompts the user typed
 *   · >= 5 model responses
 *   · >= 3 of those responses with thinking
 *   · >= 1 tool call, using >= 5 different tools
 *   · <= 25% of tool results are errors
 *   · <= 25% of prompts are automatic
 *
 * Money rules: claude-opus-5 / claude-opus-5-5 earn 33% of the token rate, and
 * a call the recording proxy did not see earns 25%; the two multiply (8.25%).
 */

export const COLLECTED_MODELS = [
  "claude-fable-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
  "claude-opus-5",
  "claude-opus-5-5",
];

/** Models whose calls earn a share (33%) of the token rate. */
export const REDUCED_RATE_PREFIXES = ["claude-opus-5"];

/** Calls the recording proxy did not see earn this share of the rate. */
export const PROXY_UNSEEN_MULTIPLIER = 0.25;

/** Session minimums. */
export const REQUIREMENTS = {
  typedPrompts: 2,
  modelResponses: 5,
  responsesWithThinking: 3,
  toolCalls: 1,
  differentTools: 5,
  maxFailedToolRatio: 0.25,
  maxAutomaticPromptRatio: 0.25,
};

/** File tools that carry a code edit. */
export const CODE_CHANGE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** Writes to these are prose or data and do not make a session a coding session. */
export const PROSE_DATA_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".rst",
  ".txt",
  ".csv",
  ".tsv",
]);

const THINKING_BLOCK_TYPES = new Set(["thinking", "reasoning", "redacted_thinking"]);

const AUTOMATIC_PROMPT_PATTERNS = [
  /^continue[.!]?$/i,
  /^continue (please|now)[.!]?$/i,
  /^go on[.!]?$/i,
  /^keep going[.!]?$/i,
  /^proceed[.!]?$/i,
  /^resume[.!]?$/i,
  /^yes,? continue[.!]?$/i,
];

const SCHEDULED_PROMPT_PATTERN = /(\[scheduled\]|scheduled task|keepalive|cron job|automated run)/i;

/** A shell command that writes a file: redirection, tee, in-place sed, heredoc. */
const SHELL_WRITE_PATTERN = /(^|\s)(>>?\s*\S|tee\s+|sed\s+-i\b|perl\s+-i\b|patch\s+-p)/;

export function isCollectedModel(model) {
  return typeof model === "string" && COLLECTED_MODELS.includes(model);
}

export function modelRateMultiplier(model) {
  if (typeof model !== "string") return 1;
  return REDUCED_RATE_PREFIXES.some((prefix) => model.startsWith(prefix)) ? 0.33 : 1;
}

export function extensionOf(path) {
  if (typeof path !== "string") return "";
  const base = path.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

export function isProseOrData(path) {
  return PROSE_DATA_EXTENSIONS.has(extensionOf(path));
}

/** Parse JSONL. Malformed lines (a live, half-written session) are counted, never thrown. */
export function parseSession(text) {
  const entries = [];
  let malformed = 0;
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) entries.push(value);
      else if (value) malformed += 1;
    } catch {
      malformed += 1;
    }
  }
  return { entries, malformed };
}

function contentBlocks(entry) {
  const content = entry?.message?.content;
  if (Array.isArray(content)) return content;
  return [];
}

function addUsage(total, usage) {
  if (!usage || typeof usage !== "object") return;
  for (const key of [
    "input_tokens",
    "output_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
  ]) {
    const value = Number(usage[key]);
    if (Number.isFinite(value) && value > 0) total[key] = (total[key] ?? 0) + value;
  }
}

function normalizePrompt(text) {
  return String(text).trim().replace(/\s+/g, " ").toLowerCase();
}

function promptText(entry) {
  const content = entry?.message?.content;
  if (typeof content === "string") return content;
  const texts = contentBlocks(entry)
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text);
  return texts.length ? texts.join("\n") : "";
}

/**
 * Analyze one transcript.
 *
 * @param {string} text JSONL contents
 * @param {{proxySeen?: boolean, ratePerMillion?: number, label?: string, legacy?: boolean}} [options]
 *   legacy: session first uploaded before 2026-11-20 12:00 UTC — only needs one
 *   typed prompt and no minimum number of different tools.
 */
export function analyzeSession(text, options = {}) {
  const proxySeen = options.proxySeen !== false;
  const ratePerMillion = options.ratePerMillion ?? 0;
  const legacy = options.legacy === true;
  const { entries, malformed } = parseSession(text);

  const models = new Map();
  const toolUses = new Map();
  const usage = {};
  const codeFiles = new Set();
  const proseWrites = new Set();
  const promptHashes = new Set();
  const shellCommands = [];

  let assistantEntries = 0;
  let thinkingEntries = 0;
  let thinkingBlocks = 0;
  let toolCalls = 0;
  let toolResults = 0;
  let failedToolResults = 0;
  let typedPrompts = 0;
  let automaticPrompts = 0;
  let sessionId = null;
  let cwd = null;
  let lastPromptKey = null;

  for (const entry of entries) {
    if (!sessionId && typeof entry.sessionId === "string") sessionId = entry.sessionId;
    if (!cwd && typeof entry.cwd === "string") cwd = entry.cwd;

    if (entry.type === "user") {
      const blocks = contentBlocks(entry);
      const toolResultBlocks = blocks.filter((block) => block?.type === "tool_result");
      if (toolResultBlocks.length > 0) {
        for (const block of toolResultBlocks) {
          toolResults += 1;
          const failed =
            block.is_error === true ||
            (typeof block.content === "string" && /^error:/i.test(block.content.trim()));
          if (failed) failedToolResults += 1;
        }
        continue;
      }

      const prompt = promptText(entry);
      if (!prompt.trim()) continue;
      const key = normalizePrompt(prompt);
      const isAutomatic =
        AUTOMATIC_PROMPT_PATTERNS.some((pattern) => pattern.test(key)) ||
        SCHEDULED_PROMPT_PATTERN.test(prompt) ||
        (lastPromptKey !== null && key === lastPromptKey);
      if (isAutomatic) automaticPrompts += 1;
      else {
        typedPrompts += 1;
        promptHashes.add(key);
      }
      lastPromptKey = key;
      continue;
    }

    if (entry.type !== "assistant") continue;

    assistantEntries += 1;
    const model = entry?.message?.model;
    if (typeof model === "string") models.set(model, (models.get(model) ?? 0) + 1);
    addUsage(usage, entry?.message?.usage);

    let entryHasThinking = false;
    for (const block of contentBlocks(entry)) {
      if (!block || typeof block !== "object") continue;
      if (THINKING_BLOCK_TYPES.has(block.type)) {
        thinkingBlocks += 1;
        entryHasThinking = true;
        continue;
      }
      if (block.type !== "tool_use") continue;
      toolCalls += 1;
      const name = String(block.name ?? "unknown");
      toolUses.set(name, (toolUses.get(name) ?? 0) + 1);

      const input = block.input ?? {};
      const path =
        input.file_path ?? input.path ?? input.notebook_path ?? input.filePath ?? null;
      if (CODE_CHANGE_TOOLS.has(name) && typeof path === "string") {
        if (isProseOrData(path)) proseWrites.add(path);
        else codeFiles.add(path);
      }
      if (name === "Bash" && typeof input.command === "string") {
        shellCommands.push(input.command);
        if (SHELL_WRITE_PATTERN.test(input.command)) {
          for (const candidate of input.command.split(/\s+/)) {
            if (!/^[^\s|>&;]+$/.test(candidate)) continue;
            if (!isProseOrData(candidate) && extensionOf(candidate)) codeFiles.add(candidate);
          }
        }
      }
    }
    if (entryHasThinking) thinkingEntries += 1;
  }

  const modelList = [...models.keys()];
  const primaryModel = modelList.sort((a, b) => models.get(b) - models.get(a))[0] ?? null;
  const offScopeModels = modelList.filter((model) => !isCollectedModel(model));
  const totalPrompts = typedPrompts + automaticPrompts;
  const automaticPromptRatio = totalPrompts === 0 ? 0 : automaticPrompts / totalPrompts;
  const failedToolRatio = toolResults === 0 ? 0 : failedToolResults / toolResults;
  const differentTools = toolUses.size;

  const totalTokens =
    (usage.input_tokens ?? 0) +
    (usage.output_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0);

  const rateMultiplier = modelRateMultiplier(primaryModel);
  const proxyMultiplier = proxySeen ? 1 : PROXY_UNSEEN_MULTIPLIER;
  const minTypedPrompts = legacy ? 1 : REQUIREMENTS.typedPrompts;
  const minDifferentTools = legacy ? 1 : REQUIREMENTS.differentTools;

  const checks = [
    {
      id: "collected-model",
      label: "Collected model only",
      ok: offScopeModels.length === 0 && primaryModel !== null,
      detail: modelList.length
        ? modelList
            .map((model) => `${model}${isCollectedModel(model) ? "" : " (not collected)"}`)
            .join(", ")
        : "no model recorded",
      fix: `Set the model to one of ${COLLECTED_MODELS.join(", ")} — including for subagents, or the session is held as "no buyer yet" (rejected when the session itself ran on another model).`,
      blocking: true,
    },
    {
      id: "reasoning-summaries",
      label: "Reasoning summaries on",
      ok: thinkingBlocks > 0,
      detail: `${thinkingBlocks} thinking block${thinkingBlocks === 1 ? "" : "s"}`,
      fix: "Turn reasoning summaries on before the session. Without them the session is rejected and can never be credited.",
      blocking: true,
    },
    {
      id: "changes-code",
      label: "Changes code (not prose or data)",
      ok: codeFiles.size > 0,
      detail: codeFiles.size
        ? `${codeFiles.size} code file${codeFiles.size === 1 ? "" : "s"} written`
        : proseWrites.size
          ? `only prose/data written (${[...proseWrites].slice(0, 3).join(", ")})`
          : "no code file written",
      fix: "Have the agent write a source, configuration or build file with Edit/MultiEdit/Write/NotebookEdit. .md, .txt, .csv and similar do not count, so a docs- or data-only session is held and not paid.",
    },
    {
      id: "typed-prompts",
      label: `At least ${minTypedPrompts} prompts you typed`,
      ok: typedPrompts >= minTypedPrompts,
      detail: `${typedPrompts} typed, ${automaticPrompts} automatic`,
      fix: `Type at least ${minTypedPrompts} real instructions; "continue"-style nudges and scheduled prompts do not count.`,
    },
    {
      id: "model-responses",
      label: `At least ${REQUIREMENTS.modelResponses} model responses`,
      ok: assistantEntries >= REQUIREMENTS.modelResponses,
      detail: `${assistantEntries} response${assistantEntries === 1 ? "" : "s"}`,
      fix: `Keep working in the same session until it holds ${REQUIREMENTS.modelResponses} model responses.`,
    },
    {
      id: "responses-with-thinking",
      label: `At least ${REQUIREMENTS.responsesWithThinking} responses with thinking`,
      ok: thinkingEntries >= REQUIREMENTS.responsesWithThinking,
      detail: `${thinkingEntries} response${thinkingEntries === 1 ? "" : "s"} with thinking`,
      fix: "Leave thinking on for more turns — at least 3 responses must carry thinking.",
    },
    {
      id: "tool-calls",
      label: `At least ${REQUIREMENTS.toolCalls} tool call`,
      ok: toolCalls >= REQUIREMENTS.toolCalls,
      detail: `${toolCalls} tool call${toolCalls === 1 ? "" : "s"}`,
      fix: "Let the agent act: a session with no tool call is held.",
    },
    {
      id: "different-tools",
      label: `At least ${minDifferentTools} different tools`,
      ok: differentTools >= minDifferentTools,
      detail: `${differentTools} different tool${differentTools === 1 ? "" : "s"}${
        differentTools ? ` (${[...toolUses.keys()].join(", ")})` : ""
      }`,
      fix: `Mix tools as real work does — commands, reading, writing, editing and one more (web search, an MCP tool, a skill or a subagent) — to reach ${minDifferentTools} different tools.`,
    },
    {
      id: "failed-tools",
      label: "At most 25% failed tool calls",
      ok: failedToolRatio <= REQUIREMENTS.maxFailedToolRatio,
      detail: `${failedToolResults}/${toolResults} failed (${Math.round(failedToolRatio * 100)}%)`,
      fix: "Too many failing commands pushes the session under review; fix the environment or the command before retrying.",
    },
    {
      id: "automatic-prompts",
      label: "At most 25% automatic prompts",
      ok: automaticPromptRatio <= REQUIREMENTS.maxAutomaticPromptRatio,
      detail: `${automaticPrompts}/${totalPrompts} automatic (${Math.round(automaticPromptRatio * 100)}%)`,
      fix: "Drive the session yourself instead of scheduling it or repeating the last prompt.",
    },
  ];

  const blockingFailed = checks.filter((check) => check.blocking && !check.ok);
  const otherFailed = checks.filter((check) => !check.blocking && !check.ok);
  const status = blockingFailed.length ? "rejected" : otherFailed.length ? "held" : "accepted";

  return {
    label: options.label ?? null,
    sessionId,
    cwd,
    malformedLines: malformed,
    models: modelList,
    primaryModel,
    offScopeModels,
    assistantEntries,
    typedPrompts,
    automaticPrompts,
    thinkingBlocks,
    thinkingEntries,
    toolCalls,
    differentTools,
    toolUses: Object.fromEntries([...toolUses.entries()].sort((a, b) => b[1] - a[1])),
    toolResults,
    failedToolResults,
    codeFiles: [...codeFiles],
    proseWrites: [...proseWrites],
    usage,
    totalTokens,
    checks,
    failedChecks: checks.filter((check) => !check.ok).map((check) => check.id),
    accepted: status === "accepted",
    status,
    reward: {
      ratePerMillion,
      modelMultiplier: rateMultiplier,
      proxySeen,
      proxyMultiplier,
      effectiveMultiplier: Number((rateMultiplier * proxyMultiplier).toFixed(4)),
      effectiveTokens: Math.round(totalTokens * rateMultiplier * proxyMultiplier),
      estimatedUsd:
        ratePerMillion > 0
          ? Number(((totalTokens * rateMultiplier * proxyMultiplier * ratePerMillion) / 1_000_000).toFixed(4))
          : null,
    },
  };
}

/** Analyze every *.jsonl under a directory tree (e.g. ~/.claude/projects). */
export async function analyzeDirectory(dir, options = {}) {
  const { readdir, readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const results = [];

  async function walk(current) {
    let listing = [];
    try {
      listing = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of listing) {
      const full = join(current, item.name);
      if (item.isDirectory()) await walk(full);
      else if (item.name.endsWith(".jsonl")) {
        try {
          results.push(analyzeSession(await readFile(full, "utf8"), { ...options, label: full }));
        } catch {
          // unreadable transcript: skip rather than abort the whole scan
        }
      }
    }
  }

  await walk(dir);
  return results;
}

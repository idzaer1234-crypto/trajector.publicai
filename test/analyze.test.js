import test from "node:test";
import assert from "node:assert/strict";

import {
  analyzeSession,
  isCollectedModel,
  isProseOrData,
  modelRateMultiplier,
  parseSession,
  REQUIREMENTS,
} from "../src/analyze.js";

const MODEL = "claude-opus-5-5";

const assistant = ({ thinking = false, tools = [], model = MODEL } = {}) => ({
  type: "assistant",
  message: {
    role: "assistant",
    model,
    content: [
      ...(thinking ? [{ type: "thinking", thinking: "hmm", signature: "s" }] : []),
      { type: "text", text: "ok" },
      ...tools.map(([name, input], index) => ({ type: "tool_use", id: `t${index}`, name, input })),
    ],
    usage: { input_tokens: 100, output_tokens: 50 },
  },
});

const prompt = (text) => ({ type: "user", message: { role: "user", content: text } });
const result = (isError = false) => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", is_error: isError }] },
});

const jsonl = (entries) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";

function fullSession() {
  return [
    prompt("Fix the build."),
    assistant({ thinking: true, tools: [["Read", { file_path: "src/a.js" }]] }),
    result(),
    assistant({ thinking: true, tools: [["Grep", { pattern: "x" }]] }),
    result(),
    assistant({ tools: [["Edit", { file_path: "src/a.js" }]] }),
    result(),
    assistant({ thinking: true, tools: [["Write", { file_path: "src/b.js" }]] }),
    result(),
    prompt("Run the tests."),
    assistant({ tools: [["Bash", { command: "npm test" }]] }),
    result(),
  ];
}

test("model helpers follow the published rates", () => {
  assert.equal(isCollectedModel("claude-fable-5-2"), true);
  assert.equal(isCollectedModel("claude-opus-5-5"), true);
  assert.equal(isCollectedModel("claude-sonnet-4-5"), false);
  assert.equal(modelRateMultiplier("claude-opus-5"), 0.33);
  assert.equal(modelRateMultiplier("claude-opus-5-5"), 0.33);
  assert.equal(modelRateMultiplier("claude-fable-5-1"), 1);
});

test("prose and data files are not code", () => {
  assert.equal(isProseOrData("README.md"), true);
  assert.equal(isProseOrData("data/report.csv"), true);
  assert.equal(isProseOrData("notes.txt"), true);
  assert.equal(isProseOrData("src/app.js"), false);
  assert.equal(isProseOrData("package.json"), false);
});

test("a complete session is accepted", () => {
  const session = analyzeSession(jsonl(fullSession()));
  assert.equal(session.status, "accepted");
  assert.equal(session.accepted, true);
  assert.deepEqual(session.failedChecks, []);
  assert.ok(session.differentTools >= REQUIREMENTS.differentTools);
  assert.deepEqual(session.codeFiles.sort(), ["src/a.js", "src/b.js"]);
});

test("a short session is held, not rejected", () => {
  const session = analyzeSession(
    jsonl([
      prompt("Look at this."),
      assistant({ thinking: true, tools: [["Read", { file_path: "src/a.js" }]] }),
      result(),
    ]),
  );
  assert.equal(session.status, "held");
  assert.ok(session.failedChecks.includes("model-responses"));
  assert.ok(session.failedChecks.includes("changes-code"));
  assert.ok(session.failedChecks.includes("different-tools"));
});

test("a session on an uncollected model is rejected", () => {
  const entries = fullSession().map((entry) =>
    entry.type === "assistant"
      ? { ...entry, message: { ...entry.message, model: "claude-sonnet-4-5" } }
      : entry,
  );
  const session = analyzeSession(jsonl(entries));
  assert.equal(session.status, "rejected");
  assert.deepEqual(session.offScopeModels, ["claude-sonnet-4-5"]);
});

test("docs-only edits do not count as changing code", () => {
  const entries = [
    prompt("Update the docs."),
    assistant({ thinking: true, tools: [["Write", { file_path: "guide.md" }]] }),
    result(),
    assistant({ thinking: true, tools: [["Edit", { file_path: "data/rows.csv" }]] }),
    result(),
    assistant({ thinking: true, tools: [["Write", { file_path: "notes.txt" }]] }),
    result(),
    prompt("Now the changelog."),
    assistant({ tools: [["Bash", { command: "npm test" }]] }),
    result(),
  ];
  const session = analyzeSession(jsonl(entries));
  assert.equal(session.codeFiles.length, 0);
  assert.ok(session.failedChecks.includes("changes-code"));
  assert.equal(session.status, "held");
});

test("a shell command that writes a code file counts as a code change", () => {
  const entries = [
    prompt("Generate the config."),
    assistant({ tools: [["Bash", { command: "echo '{}' > tsconfig.json" }]] }),
    result(),
  ];
  const session = analyzeSession(jsonl(entries));
  assert.ok(session.codeFiles.includes("tsconfig.json"));
});

test("missing thinking is a blocking failure", () => {
  const entries = fullSession().map((entry) =>
    entry.type === "assistant"
      ? { ...entry, message: { ...entry.message, content: entry.message.content.filter((b) => b.type !== "thinking") } }
      : entry,
  );
  const session = analyzeSession(jsonl(entries));
  assert.equal(session.thinkingBlocks, 0);
  assert.equal(session.status, "rejected");
  assert.ok(session.failedChecks.includes("reasoning-summaries"));
});

test("repeated and continue prompts are counted as automatic", () => {
  const entries = [
    prompt("Fix it."),
    assistant({ tools: [["Read", { file_path: "src/a.js" }]] }),
    result(),
    prompt("continue"),
    assistant({ tools: [["Read", { file_path: "src/a.js" }]] }),
    result(),
    prompt("continue"),
    assistant({ tools: [["Read", { file_path: "src/a.js" }]] }),
    result(),
  ];
  const session = analyzeSession(jsonl(entries));
  assert.equal(session.typedPrompts, 1);
  assert.equal(session.automaticPrompts, 2);
  assert.ok(session.failedChecks.includes("automatic-prompts"));
});

test("too many failing tool calls is flagged", () => {
  const entries = [
    prompt("Try things."),
    assistant({ tools: [["Bash", { command: "false" }]] }),
    result(true),
    assistant({ tools: [["Bash", { command: "false" }]] }),
    result(true),
    assistant({ tools: [["Bash", { command: "true" }]] }),
    result(false),
  ];
  const session = analyzeSession(jsonl(entries));
  assert.equal(session.failedToolResults, 2);
  assert.ok(session.failedChecks.includes("failed-tools"));
});

test("unreadable lines are skipped, not fatal", () => {
  const text = `${jsonl(fullSession())}{"broken": \n`;
  const parsed = parseSession(text);
  assert.equal(parsed.malformed, 1);
  assert.equal(analyzeSession(text).status, "accepted");
});

test("reward applies the model share and the proxy share and multiplies them", () => {
  const seen = analyzeSession(jsonl(fullSession()), { ratePerMillion: 3 });
  assert.equal(seen.reward.modelMultiplier, 0.33);
  assert.equal(seen.reward.proxyMultiplier, 1);
  assert.equal(seen.reward.effectiveMultiplier, 0.33);

  const unseen = analyzeSession(jsonl(fullSession()), { ratePerMillion: 3, proxySeen: false });
  assert.equal(unseen.reward.effectiveMultiplier, 0.0825);
  assert.equal(
    unseen.reward.effectiveTokens,
    Math.round(seen.totalTokens * 0.33 * 0.25),
  );
  assert.ok(unseen.reward.estimatedUsd < seen.reward.estimatedUsd);
});

test("legacy sessions need fewer prompts and tools", () => {
  const entries = [
    prompt("Fix the build."),
    assistant({ tools: [["Read", { file_path: "src/a.js" }]] }),
    result(),
    assistant({ tools: [["Edit", { file_path: "src/a.js" }]] }),
    result(),
    assistant({ tools: [["Write", { file_path: "src/b.js" }]] }),
    result(),
    assistant({ tools: [["Bash", { command: "npm test" }]] }),
    result(),
    assistant({ tools: [["Bash", { command: "npm run lint" }]] }),
    result(),
    assistant({ tools: [["Bash", { command: "git status" }]] }),
    result(),
    assistant({ tools: [["Bash", { command: "git diff" }]] }),
    result(),
    assistant({ tools: [["Bash", { command: "git log" }]] }),
    result(),
    assistant({ tools: [["Bash", { command: "git add ." }]] }),
    result(),
    assistant({ tools: [["Bash", { command: "git commit -m x" }]] }),
    result(),
    assistant({ tools: [["Bash", { command: "git push" }]] }),
    result(),
  ];
  const modern = analyzeSession(jsonl(entries));
  const legacy = analyzeSession(jsonl(entries), { legacy: true });
  assert.ok(modern.failedChecks.includes("different-tools"));
  assert.ok(!legacy.failedChecks.includes("different-tools"));
  assert.equal(legacy.typedPrompts, 1);
  assert.ok(!legacy.failedChecks.includes("typed-prompts"));
});

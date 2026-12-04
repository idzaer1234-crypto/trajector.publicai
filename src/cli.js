#!/usr/bin/env node
/**
 * trajector-check — report whether a Claude Code session will be accepted,
 * held or rejected by Trajector, and what to change if it will not.
 *
 *   trajector-check <session.jsonl ...>      check specific transcripts
 *   trajector-check                          scan ~/.claude/projects
 *   trajector-check --json <session.jsonl>   machine-readable output
 *
 * Options
 *   --rate <usd>   USD per 1M tokens, adds a reward estimate
 *   --no-proxy     calls were not seen by the recording proxy (25%)
 *   --legacy       session first uploaded before 2026-11-20 12:00 UTC
 *   --json         print JSON
 *   --quiet        no summary line
 *
 * Exit code 0 when every session is accepted, 1 when any is held or rejected,
 * 2 on a usage or read error.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { analyzeDirectory, analyzeSession, COLLECTED_MODELS, REQUIREMENTS } from "./analyze.js";

const HELP = `trajector-check — will Trajector accept this session?

  trajector-check [session.jsonl ...] [options]

Options
  --rate <usd>   USD per 1M tokens, adds a reward estimate
  --no-proxy     calls were not seen by the recording proxy (25% rate)
  --legacy       session first uploaded before 2026-11-20 12:00 UTC
  --json         machine-readable output
  --quiet        no summary line

Collected models: ${COLLECTED_MODELS.join(", ")}
Minimums: ${REQUIREMENTS.typedPrompts} typed prompts, ${REQUIREMENTS.modelResponses} model responses,
${REQUIREMENTS.responsesWithThinking} with thinking, ${REQUIREMENTS.differentTools} different tools,
one code file written, <=25% failed tools, <=25% automatic prompts.`;

const options = { proxySeen: true, ratePerMillion: 0, legacy: false, json: false, quiet: false };
const paths = [];

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--json") options.json = true;
  else if (arg === "--quiet") options.quiet = true;
  else if (arg === "--no-proxy") options.proxySeen = false;
  else if (arg === "--legacy") options.legacy = true;
  else if (arg === "--rate") options.ratePerMillion = Number(argv[++i]);
  else if (arg === "--help" || arg === "-h") {
    console.log(HELP);
    process.exit(0);
  } else if (arg.startsWith("-")) {
    console.error(`Unknown option: ${arg}\n`);
    console.error(HELP);
    process.exit(2);
  } else paths.push(arg);
}

if (!Number.isFinite(options.ratePerMillion) || options.ratePerMillion < 0) {
  console.error("--rate needs a number >= 0");
  process.exit(2);
}

const results = [];

if (paths.length > 0) {
  for (const path of paths) {
    try {
      results.push(analyzeSession(await readFile(path, "utf8"), { ...options, label: path }));
    } catch (error) {
      console.error(`Cannot read ${path}: ${error.message}`);
      process.exitCode = 2;
    }
  }
} else {
  const dir = join(homedir(), ".claude", "projects");
  const found = await analyzeDirectory(dir, options);
  if (found.length === 0) {
    console.error(
      `No .jsonl transcripts under ${dir}.\n` +
        "Pass a session file, e.g. trajector-check ~/.claude/projects/<project>/<session-id>.jsonl",
    );
    process.exit(2);
  }
  results.push(...found);
}

if (options.json) {
  console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
} else {
  for (const result of results) console.log(render(result, options));
}

if (!options.json && !options.quiet) {
  const count = (status) => results.filter((r) => r.status === status).length;
  console.log(
    `\n${count("accepted")}/${results.length} accepted · ${count("held")} held · ${count("rejected")} rejected`,
  );
}

if (results.some((result) => !result.accepted)) process.exitCode = 1;

function render(result, opts) {
  const lines = [];
  lines.push(`── ${result.label ? basename(result.label) : (result.sessionId ?? "session")} ──`);
  if (result.primaryModel) lines.push(`model       ${result.primaryModel}`);
  lines.push(
    `volume      ${result.totalTokens.toLocaleString("en-US")} tokens · ${result.assistantEntries} responses · ${result.typedPrompts} typed prompts`,
  );
  lines.push(`status      ${result.status.toUpperCase()}`);
  if (result.malformedLines) lines.push(`note        ${result.malformedLines} unreadable line(s) skipped`);
  lines.push("");
  for (const check of result.checks) {
    lines.push(`  ${check.ok ? "[ok]  " : "[FAIL]"} ${check.label} — ${check.detail}`);
  }
  const failed = result.checks.filter((check) => !check.ok);
  if (failed.length) {
    lines.push("");
    lines.push("  What to change:");
    for (const check of failed) lines.push(`   · ${check.fix}`);
  }
  if (opts.ratePerMillion > 0) {
    lines.push("");
    if (!result.accepted) {
      lines.push(`  reward      nothing while ${result.status} (${result.totalTokens.toLocaleString("en-US")} tokens would be counted once accepted)`);
    } else {
      const reward = result.reward;
      lines.push(
        `  reward      $${(reward.estimatedUsd ?? 0).toFixed(4)} = ${reward.effectiveTokens.toLocaleString("en-US")} effective tokens ` +
          `(model ×${reward.modelMultiplier}${reward.proxySeen ? "" : `, proxy-unseen ×${reward.proxyMultiplier}`})`,
      );
    }
  }
  return lines.join("\n");
}

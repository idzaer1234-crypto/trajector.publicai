/**
 * Builds the JSONL fixtures used by the tests and by `npm run check`.
 *
 *   node scripts/make-fixtures.js
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "fixtures");

const MODEL = "claude-opus-5-5";

function userPrompt(text) {
  return { type: "user", sessionId: "fixture", cwd: "/work/app", message: { role: "user", content: text } };
}

function toolResult(isError = false) {
  return {
    type: "user",
    sessionId: "fixture",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t", is_error: isError, content: isError ? "error: not found" : "ok" }],
    },
  };
}

function assistant({ thinking = false, tools = [], model = MODEL, text = "Working on it." }) {
  const content = [];
  if (thinking) content.push({ type: "thinking", thinking: "Considering the change…", signature: "sig" });
  content.push({ type: "text", text });
  for (const [name, input] of tools) content.push({ type: "tool_use", id: `tu_${name}`, name, input });
  return {
    type: "assistant",
    sessionId: "fixture",
    message: {
      role: "assistant",
      model,
      content,
      usage: { input_tokens: 1200, output_tokens: 400 },
    },
  };
}

const accepted = [
  userPrompt("Fix the failing build in src/app.js and add a regression test."),
  assistant({ thinking: true, tools: [["Read", { file_path: "src/app.js" }]] }),
  toolResult(),
  assistant({ thinking: true, tools: [["Grep", { pattern: "build" }]] }),
  toolResult(),
  assistant({ tools: [["Edit", { file_path: "src/app.js" }]] }),
  toolResult(),
  assistant({ thinking: true, tools: [["Write", { file_path: "test/app.test.js" }]] }),
  toolResult(),
  userPrompt("Now run the tests and commit if they pass."),
  assistant({ tools: [["Bash", { command: "npm test" }]] }),
  toolResult(),
  assistant({ tools: [["Bash", { command: "git commit -am fix" }]] }),
  toolResult(false),
];

const heldShortDocsOnly = [
  userPrompt("Tidy up the README please."),
  assistant({ thinking: true, tools: [["Read", { file_path: "README.md" }]] }),
  toolResult(),
  assistant({ tools: [["Write", { file_path: "README.md" }]] }),
  toolResult(),
  userPrompt("continue"),
  assistant({ tools: [["Write", { file_path: "notes.txt" }]] }),
  toolResult(),
];

const rejectedModel = [
  userPrompt("Refactor the payment module."),
  assistant({ model: "claude-sonnet-4-5", thinking: true, tools: [["Edit", { file_path: "src/pay.js" }]] }),
  toolResult(),
  assistant({ model: "claude-sonnet-4-5", thinking: true, tools: [["Read", { file_path: "src/pay.js" }]] }),
  toolResult(),
  assistant({ model: "claude-sonnet-4-5", thinking: true, tools: [["Bash", { command: "npm test" }]] }),
  toolResult(),
  assistant({ model: "claude-sonnet-4-5", tools: [["Grep", { pattern: "pay" }]] }),
  toolResult(),
  assistant({ model: "claude-sonnet-4-5", tools: [["Glob", { pattern: "**/*.js" }]] }),
  toolResult(),
];

await mkdir(outDir, { recursive: true });
for (const [name, entries] of [
  ["accepted.jsonl", accepted],
  ["held-docs-only.jsonl", heldShortDocsOnly],
  ["rejected-model.jsonl", rejectedModel],
]) {
  await writeFile(join(outDir, name), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n", "utf8");
  console.log(`wrote fixtures/${name}`);
}

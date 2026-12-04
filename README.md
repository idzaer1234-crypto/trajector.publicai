# trajector-session-check

Answers one question for a Trajector contributor: **will this Claude Code session be accepted, or is it being held — and why?**

Trajector's dashboard shows a session as held (*"Sessions that don't change any code are held and not paid"*) without saying which of its requirements failed. This tool reads a Claude Code JSONL transcript locally and reports every rule from the beta docs, one line each.

## Use

```bash
node src/cli.js ~/.claude/projects/<project>/<session-id>.jsonl
node src/cli.js ~/.claude/projects        # scan every transcript
node src/cli.js --rate 3 session.jsonl    # add a reward estimate at $3 / 1M tokens
node src/cli.js --json session.jsonl      # machine-readable
```

Exit code is `0` when every session passes, `1` when one is held or rejected, so it can gate a wrapper script.

## Rules it checks

From `docs.publicai.io/.../publicai-trajector-cli/rewards` §2:

| Requirement | Accepted when | Blocking? |
| --- | --- | --- |
| Collected model | every model in the session is `claude-fable-5`, `-5-1`, `-5-2`, `claude-opus-5` or `claude-opus-5-5` | yes — rejected / "no buyer yet" |
| Reasoning summaries | at least one thinking block is recorded | yes — rejected |
| Changes code | ≥1 source/config/build file written by `Edit`, `MultiEdit`, `Write`, `NotebookEdit` or a shell write; `.md`, `.txt`, `.csv` do not count | no — held |
| Prompts you typed | ≥2, excluding `continue` nudges, repeats and scheduled prompts | no — held |
| Model responses | ≥5 | no — held |
| Responses with thinking | ≥3 | no — held |
| Tool calls | ≥1, using ≥5 different tools | no — held |
| Failed tool calls | ≤25% of tool results | no — held / review |
| Automatic prompts | ≤25% of prompts | no — held / review |

Sessions first uploaded before 2026-11-20 12:00 UTC: pass `--legacy` (one typed prompt, no five-tool minimum).

## Reward estimate

```
reward = tokens × rate × modelShare × proxyShare
```

`claude-opus-5` and `claude-opus-5-5` earn 33% of the rate; a call the recording proxy did not see earns 25% of it (`--no-proxy`). Both apply and multiply, so an opus call the proxy missed is worth 8.25%.

## Limits

- The transcript is read locally; nothing is uploaded.
- Prompt classification (`continue`, repeats, scheduled markers) and shell-write detection are heuristics, and the docs say the real check is done server-side per conversation, subagents included.
- Token counts come from the `usage` field of each response, added up; they are not Trajector's ledger numbers.

## Test

```bash
npm test          # node:test, no dependencies
npm run fixtures  # regenerate fixtures/*.jsonl
npm run check     # report on the three fixtures
```

## Accuracy notice

This is a **local heuristic**, not Trajector's server-side acceptance decision or reward ledger. Do not use its `accepted`, `held`, `rejected` or reward estimate as a guarantee of payment.

Known accuracy gaps tracked in [issue #1](https://github.com/idzaer1234-crypto/trajector.publicai/issues/1):
- Official reward multipliers are applied per model call, not once to the session's primary model.
- Proxy visibility changes the reward per call; a single session-wide `--no-proxy` switch cannot represent mixed visibility.
- Main-conversation and subagent checks are not all aggregated in the same way.
- A mixed-model session/subagent can be held for review or as "no buyer yet"; a local model mismatch alone is not enough to infer final server status.

Use the official [Rewards rules](https://docs.publicai.io/publicai-documentation/publicai-trajector-cli/rewards) and the **My data** status in your Trajector account as the source of truth.

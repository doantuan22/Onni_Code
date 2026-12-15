# Command Code CLI over ACP — golden fixtures

Runner: `commandcode-acp-runner.ts`; dialect and mapper: `commandcode-ui-mapper.ts` over the shared
`acp-ui-mapper.ts`.

## Provenance

Every transcript here is a **live capture** from `command-code` 1.96.2 (npm `command-code@1.96.2`)
on Windows 11, recorded on 2026-12-15 by piping JSON-RPC to and from a real
`command-code --no-auto-update acp` child. No frame was written by hand. What was trimmed, and
nothing else:

- `session/new`'s `models.availableModels` and the `configOptions` select lists are cut to three;
  `available_commands_update` carries an empty command list;
- the capture machine's cwd is replaced by `/work/repo` and the real session ids by fixed UUIDs.

| Fixture | What it shows |
|---|---|
| `tool-lifecycle` | One turn: an assistant message, a `read_file` call (`Read: /work/repo/hello.txt`, kind `read`) and a `write_file` call (`Write: /work/repo/out.txt`, kind `edit`) — each `pending` → `in_progress` → `completed`, the write carrying an ACP `diff` content block — the standard `usage` on the `session/prompt` result, and `stopReason: "end_turn"`. The session is switched to `bypass` with `session/set_mode` before the prompt, like the runner does. |
| `failed-tool` | `agent_thought_chunk` reasoning, an assistant message, then a `read_file` on a missing path: the update arrives with `status: "failed"` and the CLI error text in `content`. |
| `subagent` | A sub-agent spawn: the `agent` tool arrives as an ordinary `tool_call` with `title: "agent"`, `kind: "other"` and `rawInput: {description, prompt, subagent_type}`; the dialect maps it to the protocol's `task` kind. |
| `auth-required` | No login (captured with an empty HOME/APPDATA): `initialize` succeeds, `session/new` fails with `-32000 "Not authenticated. Run \`cmd login\` in a terminal first."`. |

## What the wire carries off-schema

The CLI's ACP bridge emits near-standard ACP; what `commandcode-ui-mapper.ts` reads:

- a tool call has **no tool name**: `title` is the CLI's own line (`Read: <path>`, `Write: <path>`,
  `Shell: <command>`, …) or the bare tool name (`agent`, `search_tools`, `task_create`), so the
  dialect rebuilds the backend tool name from the title prefix;
- the sub-agent spawn is `title: "agent"`, `kind: "other"` — mapped to `toolKind: "task"` and the
  `Agent: <description>` title;
- diffs, tool output and prompt `usage` already use the standard ACP shapes (`content[].type:
  "diff"`, `content[].type: "content"`, `usage: {inputTokens, outputTokens, cachedReadTokens,
  cachedWriteTokens, totalTokens}`), so the shared mapper reads them unchanged.

The `usage_update` frame (`{used, size, cost}`) is the context-window gauge; the shared mapper
deliberately ignores it (the same reading as every other ACP backend). Command Code therefore
reports tokens, not per-turn USD, on the prompt result — `commandcode` is listed in
`RUNNERS_WITHOUT_COST`.

## What the wire does not carry

- **Plan entries (`plan.updated`)** — the CLI's ACP bridge maps `sessionUpdate: "plan"` only from a
  `todo_write` tool call (`cli.mjs` `translateAgentEvent` → `tool_queued`, 1.96.2). `todo_write`
  sits in the CLI's headless-withheld tool set (`cli.mjs`: `ux` includes `todo_write`, filtered
  into `Qe` for headless/ACP runs); a live `search_tools select:todo_write` returned only
  `task_create`. `task_create`/`task_update` arrive as ordinary tool calls, not a plan update.
  `ui-parity.test.ts` excludes the `plan.updated` row for `commandcode` with this citation; a
  frame is never fabricated to fill a row.
- **Sub-agent nesting (`parentItemId`)** — `translateAgentEvent` emits no parent attribution for
  a sub-agent's own tool calls; the matrix cell is covered by the `task`-kind tool item instead
  (like codex and cursor).

## File layout

Line 1 is a `{"fixture": {…}}` header. Every other line is `{"dir":"out"|"in","frame":<JSON-RPC
message>}` in wire order — `out` is what onni wrote to the agent's stdin, `in` is what the agent
wrote to stdout. `commandcode-ui-mapper.test.ts` replays exactly those frames through
`mapCommandCodeFrame` and compares the events with the `*.expected.json` next to each transcript.

To refresh a fixture, re-capture it against a real `command-code acp` and regenerate the expected
file from the mapper, then read the diff — an expected file is a contract, not a snapshot to accept
blindly.

# Changelog — OnniCode

All notable changes to OnniCode are recorded here. This repository keeps the cezar engine's
provenance in `NOTICE`; cezar's own release notes are not copied into it.

## 2026-12-29 — One box per turn

- **Manager rule.** Small work (up to 5 files, about 150 lines) is left to the manager; workers take
  large or multi-part work, the solo warning and base-merge hold start at 400 lines or 10 files,
  and research limits rise to 40 (24 in deep mode). A merged worker whose branch is deleted still
  counts as delivered, and a merge still writing files no longer counts as the manager's own.
- **Chat with a working manager.** A message sent while the manager works must be answered in visible text;
  Onni reminds it once if it is not. Answers to a manager question keep their link on retry, and queued
  messages are no longer lost when an ACP or Codex turn ends.
- **Leftover OpenCode process.** Checking OpenCode's sign-in and model list no longer starts its shared
  background service, which kept an `opencode serve --service` process running after every task was done.
- **Cancelled tasks stay stopped.** A task cancelled while Onni is still preparing its agent no longer starts
  the CLI afterwards, and messages waiting for a cancelled Continue are kept.
- **Worker speed.** Small test runs can proceed alongside a wide run. Workers get focused checks, reviewers report findings together, and deep mode starts at most two automatic reviews per tree.
- **Chat.** "Execution details" no longer appears again and again between messages. Lifecycle notes now
  sit inside the reply's single activity box, and turns that only carried notes join the nearest box
  instead of adding a row and a time of their own. Every note is still there when you open the box.
- **Worker clean-up.** Once a worker is accepted and merged, its worktree and branch are now really
  deleted: an empty file left by Command Code no longer counts as unsaved work. When the manager
  finishes, the worker's log, handoff, images and temporary files under `.ai/onni` are deleted too,
  and only a short summary with its cost stays. A cleaned worker can no longer be continued. Work
  that is not merged is always kept.

## 2026-12-28 — Terminal that keeps up, calmer chat

- **Terminal.** Typed text and output now appear without leaving the tab and coming back. The
  screen no longer depends only on the live socket: it reads right after each input, checks on its
  own while open, and recovers from a failed or stuck read. Fast typing is sent in order. If input
  may not have reached the shell, the terminal says so instead of sending it twice.
- **Chat.** Each reply now reads as continuous text, with all its commands, file reads and thinking
  in one box at the end. While the agent works, the closed box shows the current action, the total
  and any failures; open it for every call. Questions, notes and sign-in cards stay outside it.
- **Tab switching.** Coming back to a chat no longer shows a blank gap under the messages, and you
  return to the latest message or to where you were reading.

## 2026-12-27 — Lighter machine load, tidier worker graph

- **Activity graph.** With more than 12 workers, one expandable card now groups completed, failed,
  blocked and cancelled workers and shows a count for each outcome.
- **Heavy commands.** Tests and builds share slots with Onni's own checks across all projects.
  Worker commands only join the queue when run through `onni task heavy -- <command>`. Managers
  can see the queue and give a waiting worker priority. In Settings → Resources, choose 1–16 slots
  or leave Automatic on for 1–4 slots based on the CPU core count.
- **CPU priority.** Onni asks the system to run agents at below-normal priority and sets defaults
  for parallel work in Cargo, Go and CMake unless you've set your own. `ONNI_CPU_LIMITS=0` turns
  off both measures.
- **Worker clean-up.** Once the manager accepts and merges a worker's changes, Onni can remove its
  worktree and branch without waiting for the whole task to finish. It keeps unmerged commits and
  uncommitted changes, and waits for reviews and dependent workers to finish. Changes and Commits
  can still show the worker's work from Git history after clean-up.

## 2026-12-26 — Shorter meetings, skill tools, one built-in workflow

- **Meetings.** Replies keep only the answer: short notes an agent writes between tool calls are
  dropped, and every turn ends with a reminder of who asked and how much to say. The first agent
  answers a question to the room, the others only add or correct. An agent gets a turn from another
  one only when it is really asked (`[ASK @id]`), not when it is merely mentioned. One agent that
  fails no longer stops the whole room, and the same decision is not proposed twice.
- **Skill tools.** Agents get four read-only tools they call on their own, in every task: check the
  diff for leftovers, find who uses a file and which tests cover it, trace when code changed, and
  load a skill when one is needed. They are a separate MCP server (`onni-skills`), apart from the
  Manager–Worker ones, and each has a switch on the Skills page. Cursor and Cline use them as
  `onni skill <tool>`.
- **One built-in workflow.** Custom workflows are gone: the Workflows page, the node editor, the
  Flow view of a task and "Plan first". Every task runs the built-in default, or one step per
  picked skill (up to 8). Files in `.ai/onni/workflows/` are not deleted, only no longer read. Old
  tasks still open; an unfinished one that followed a node-graph workflow stops with a clear
  message instead of skipping its approval. An automation or script that names another workflow
  runs the default and says so on the task. Inline `steps` keep working. A one-off scheduled start
  that was confirmed with another workflow must be submitted again.
- **Built-in MCP.** Onni's workflow MCP servers (`onni-dispatch`, `onni-workspace`) are part of the
  core and always on: the experimental settings switch, its workspace config key and its
  environment override are gone, and an old config file or client sending the key is ignored.
  A backend that rejects the MCP config at start retries once without it, notes the drop and keeps
  the `onni task` CLI; dispatch still turns off with `ONNI_DISPATCH=0`.

## 2026-12-25 — Release preparation

- **Version.** Package numbering restarts: the next desktop package is `0.1`. The version shown in
  the cockpit is now the installed package's, not the engine's.
- **No lost work.** A damaged task index is backed up and its unreadable rows are kept instead of
  being treated as deleted tasks. Automatic cleanup saves or keeps worktrees with uncommitted or
  unmerged work, and only removes directories Onni manages. An isolated task never falls back to
  running in the main checkout, and cancelling during start-up no longer leaves a stuck task.
- **Safety.** Git branch and remote names are checked before a push or pull request, workflow and
  settings files are written atomically and never through a symlinked file, responses carry basic
  security headers, a fatal engine error saves state before exiting, and secrets are masked in
  desktop logs and support bundles.
- **Text.** Interface copy is rewritten in English and Vietnamese: plain wording, consistent terms,
  no internal names; safety, cost and data-loss warnings are kept.
- **Motion and controls.** One set of durations, smoother sidebar and meters, visible keyboard
  focus, and no decorative motion when the system asks for reduced motion.
- **Lighter.** Unused code, duplicate controls and the unused `undici` dependency are gone. The
  Markdown renderer loads when first needed, hidden windows stop probing terminal addresses, and
  the status check starts fewer git processes.

## 2026-12-03 — Background scenes removed

- **Removed.** The pixel-art background scenes: renderer, the eight landscapes, the sidebar and
  `/new` controls, command-palette actions, the Settings → Appearance card and the
  `/scenery-thumbs` route. A stored `appearance.scene` key is ignored; nothing needs migrating.

## 2026-11-20 — Cockpit polish and local Windows packaging

- **Workspace.** New tasks start with full-width Chat; Review stays an explicit preset and
  saved arrangements remain available. Mobile navigation is compact, Context views stay
  reachable, and the active conversation no longer has a purple outline.
- **Controls and feedback.** Larger small-button targets, focused task-settings editors,
  collapsible execution diagnostics and resume commands, and one ordinary waiting-task entry
  in the sidebar. The footer and Tools tooltip show the running engine's version.
- **Fonts and motion.** Local Vietnamese subsets for Inter and JetBrains Mono, reduced-motion
  aware scrolling, and a static decorative backdrop.
- **Windows.** Background process launches hide console windows. The packaging runbook now
  documents the bundled engine, Node.js, RTK OSS and Repo Map assets, optional checkout linking,
  script-owned desktop versioning and scoped cleanup of generated output.
- **Documentation.** Current build/test guidance replaces stale Windows failure counts;
  historical feature surveys and design records are explicitly distinguished from current
  instructions. Old installer and staging artifacts are removed before rebuilding locally.

## 2026-10-30 — Cleanup: no network in the shell, local build only

- **Desktop engine.** The shell no longer downloads anything. It runs the engine named by
  `ONNI_DESKTOP_ENTRY`, else the one `node packages/work/dist/index.js link --use` registered
  under `~/.onni/versions/current`; the Versions menu still switches between linked checkouts.
  The managed Node runtime (`node_runtime.rs`, `~/.onni/node`) and the six crates that fetched
  and unpacked it (`reqwest`, `rustls`, `sha2`, `flate2`, `tar`, `zip`) are gone — Node 20+ must
  already be installed, and the failure page says so. With no built engine the page names
  `npm install`, `npm run build` and `link --use`, plus the two environment overrides. The
  splash's download progress bar went with the download.
- **Dead flags and modules.** `ONNI_NO_BANNER` and `ONNI_DESKTOP_NO_UPDATE` had no reader left and
  are deleted, with their test/e2e plumbing. `server/tracker/config.ts`, the `Kbd` primitive and
  the unused `Separator` wrapper are gone.
- **Rename.** Every internal identifier is now `onni`: the directory `packages/work`, the
  packages `@onni/{work,contract,api-client,web,desktop}`, the `onni` command, the `ONNI_*`
  environment variables, `.ai/onni/`, `~/.onni/`, `~/.cache/onni/`, the `onni/<id8>` branch
  prefix and the desktop product `Onni Work` (`com.onni.work`). No compatibility layer and no
  data migration is included.
- **History.** `.ai/runs/` (360 files of past run logs) is removed; `.ai/specs/`,
  `.ai/skills/` and `.ai/agentic.config.json` stay.

## 2026-10-29 — Fork hardening (Phase 2)

Onni Work is now maintained as an independent project: every functional link to cezar's
upstream services is cut, while the internal identifiers still carried the upstream
`cez`/`cezar` names.

- **Attribution.** `Copyright (c) 2026 DOANTUANIT` added below the original cezar copyright in
  `LICENSE` and `packages/work/LICENSE`; new `NOTICE` records the derivation. Root `README.md`
  rewritten for Onni Work; upstream `README.zh-CN.md` / `README.zh-TW.md` removed.
- **Manifests.** `repository` metadata points at this project, `packages/work` and
  `packages/api-client` are private, all `publishConfig` entries and the stale
  `api-client` repository path are gone, `packages/desktop` and the Rust crate declare their
  license, and the Arch `PKGBUILD` no longer points at the upstream repository.
- **Updater.** The Tauri updater ships no endpoints and no public key. Every desktop update path
  (shell update, npm install/update-on-restart, first-run install, menu and IPC command) is
  compiled off. The CLI's `install`/`update`/`versions`/`use` and the self-update service are
  gated by a new `ONNI_SELF_UPDATE` flag, off by default, and answer
  "không khả dụng trong Onni Work".
- **Telemetry.** Removed outright: the service module, `/api/v1/telemetry/*` routes and contract
  schema, the cockpit's consent bar and Settings → Privacy section, and the desktop shell's
  `telemetry.rs`, `send_error_report` command and failure-page report card are gone.
- **Star count.** Removed outright: `GET /api/v1/star-count`, its contract schema and reader, the
  sidebar ⭐ chip, the first-run toast and the dialog are gone; nothing asks github.com for a count.
- **Skills.** No default team skill repository is configured: `DEFAULT_SKILLS_REPOS` is empty, so
  `GET /api/v1/config` reports `teamSkills: false` out of the box and Settings says a `skillsRepos`
  entry is needed before team skills can load. Local, agent-mirror and built-in skills are
  unaffected, and the skills repos you name yourself still load. The terminal promo banner
  (`skills-banner.ts`) is gone for the same reason.
- **Docs.** The Next.js documentation site (`docs/site`, its `docs:*` scripts and the
  `docs:*` scripts and the docs skill), `docs/upstream/`, the server-install guides, the brand assets, the ADR and
  the screenshots are removed. `docs/reference.md`, `docs/project-overview.md`,
  `docs/upstream-audit.md`, `docs/adding-issue-tracker.md`, `docs/issue-trackers.md`,
  `docs/e2e-verification.md` stays.

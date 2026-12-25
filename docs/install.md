# Installing OnniCode

OnniCode runs entirely on your machine: no account, no cloud, no database. It drives agent CLIs
you already have (Claude Code, Codex, OpenCode, and the others listed in Settings) and keeps its
state in plain files under `.ai/onni/` in each project and `~/.onni/` in your home folder.

## What you need first

- **Git.** Every task runs in its own git worktree. On Windows install Git for Windows.
- **At least one agent CLI, signed in.** OnniCode never asks for your provider password; it runs
  the CLI as you. Settings → Providers shows which ones it found.
- Optional: the GitHub CLI (`gh`, signed in) for issues, pull requests and drafts.
- Windows desktop only: WebView2 (already part of Windows 11).

## Windows desktop app

1. Run the `OnniCode_<version>_x64-setup.exe` installer you were given.
2. Launch OnniCode. It starts its own local engine; nothing is downloaded at startup.
3. Add a project: choose a folder that is a git repository.

The app is not code-signed yet, so Windows SmartScreen may warn on first run. Check that the
installer's SHA-256 matches the checksum you were given before choosing "Run anyway".

## From source (any OS)

```bash
npm install
npm run build
node packages/work/dist/index.js --repo /path/to/your/repo
```

Then open the address it prints (default `http://127.0.0.1:4321`). `npm run dev` starts the
development server with hot reload instead.

To try everything without logging in to any agent, start with mock agents:

```bash
ONNI_DRY_RUN=1 node packages/work/dist/index.js
```

## First task

1. Open **New task**, type what you want done and pick a backend (and optionally skills).
2. Watch the steps, tool calls and diff stream in. Each task has its own worktree and branch, so
   your checkout stays untouched.
3. Review the diff. Nothing merges itself; opening a pull request or merging is always your click.

## Sharing a cockpit beyond your machine

By default OnniCode listens on loopback only. If you deliberately expose it, set
`ONNI_AUTH_TOKEN` so every API call and WebSocket must send `Authorization: Bearer <token>`, and
put it behind a proxy that adds that header for browsers. See `.env.example` and `docs/reference.md`.

## Where your data lives and how to reset it

- Per project: `.ai/onni/` (runs, worktrees, settings).
- Per user: `~/.onni/` (project list, saved connections).

Delete either folder and OnniCode rebuilds what it needs. Back up `~/.onni/config.json` first if
you want to keep your project list.

## Troubleshooting

- **"No agent found"** — install an agent CLI and sign in to it in a terminal, then reopen Settings.
- **Port in use** — pass `--port <n>`.
- **A task will not start** — check `git status` in the project; a locked `index.lock` or a missing
  repository stops task creation with a one-line reason.
- Licenses of bundled third-party software: `THIRD-PARTY-LICENSES.txt` in the repository root.

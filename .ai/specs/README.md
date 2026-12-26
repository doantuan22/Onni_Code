# `.ai/specs/` — inherited design record

This directory is the **upstream design record** carried over from cezar (the MIT
engine Onni Work is forked from). The specs are numbered and dated, and they are
kept close to verbatim on purpose: they explain *why* a mechanism exists, which
the code alone cannot.

## How to read them

- **They may use old names.** A spec can say `cez`, `cezar`, `CEZ_*`,
  `@open-mercato/cezar*`, `.ai/cezar/`, `~/.cezar/`, `packages/cezar`, the
  `cez/<id8>` branch prefix or "Cezar" (the desktop product). The rename mapping
  is summarized in [`CHANGELOG.md`](../../CHANGELOG.md) and the current
  [`AGENTS.md`](../../AGENTS.md).
- **They can describe removed features.** Self-update/downgrade-able release
  channels, telemetry, npm publishing and the star-count chip no longer exist
  (see [`AGENTS.md` — Deliberately removed](../../AGENTS.md#deliberately-removed--do-not-reintroduce)).
  A spec that describes one is history, not a requirement.
- **Some links are dead.** A few specs point at directories that were never
  imported with the fork (`../runs/`, `../data-model/`, `../prototypes/`). They
  are left untouched rather than rewritten, because rewriting would turn the
  design record into a second, competing source of truth. Links to specs removed
  on 2026-12-26 were rewritten to plain text; those specs stay in git history.

## What wins on conflict

1. **The code** (`packages/`, `.env.example`, `package.json` scripts).
2. **[`AGENTS.md`](../../AGENTS.md)** — the current working rules.
3. **[`docs/`](../../docs/)** — current reference and overview.
4. **These specs** — the historical reasoning.

When a spec and the code disagree, the code is right and the spec is the
background. Do not update a spec to match a new implementation; write the change
down where it belongs (AGENTS.md, docs, an ADR, or the commit message).

## Removed specs

Uncited specs were removed on 2026-12-26; what remains is the set the code or a kept
document still refers to. The removed specs stay in git history (`git log -- .ai/specs`).

## Removed screenshots and mockups

The illustrations that lived under `assets/` (screenshots, HTML mockups, one patch) were
removed after the work they supported shipped. Image and mockup links inside the specs are
therefore dead; the text of each spec is unchanged. They remain in git history
(`git log -- .ai/specs/assets`). Only `assets/agent-terminal-tabs/` is kept.

## Adding a spec

New design work belongs in a date-numbered spec (`YYYY-MM-DD-<slug>.md`) like the
existing ones. Fork-level decisions that change direction (rather than describe a
feature) belong in [`docs/adr/`](../../docs/adr/) instead.

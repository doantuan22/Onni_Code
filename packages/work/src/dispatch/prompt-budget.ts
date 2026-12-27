/**
 * The manager brief's character budget (plan v2 §3). Every block that will be added to the brief
 * gets a ceiling here, and the worst-case fixture in `manager-prompt.test.ts` grows with it. A
 * literal sum on one side and the per-block caps on the other is how a prompt silently outgrows the
 * window it was sized for, so the total is computed, never restated.
 */
import { MANAGER_MEMORY_MAX_BYTES } from '@onni/contract';

/** The fixed part of the default brief (role, rules, integration procedure, complexity policy):
 *  measured at 7 680 characters on the shipped `orchestration/__fixtures__/manager.txt` (roster
 *  entry lines, the generated command table and the live budget line excluded), plus a small
 *  margin. The old 8 050 carried a looser historical bound from `docs/design/manager-worker.md`
 *  (Phụ lục B); a budget below its own text passes only until the next block is added. */
export const MANAGER_PROMPT_BASE_MAX_CHARS = 7_750;
/** Roster: `ROSTER_MAX_WORKERS` capability lines. */
export const MANAGER_CAPABILITIES_MAX_CHARS = 1_200;
/** The command block generated from `dispatch/commands.ts`. 2 800 holds every manager command
 *  with its brief (the roster entry alone is ~230 chars and `onni task heavy` adds its own line);
 *  at 2 100 the tail line `onni task tree` was silently dropped. */
export const MANAGER_COMMANDS_MAX_CHARS = 2_800;
/** The default-on worker exchange: its two manager commands, and its paragraph in the brief. */
export const MANAGER_EXCHANGE_COMMANDS_EXTRA_CHARS = 350;
export const MANAGER_EXCHANGE_PROMPT_MAX_CHARS = 800;
/** Room the opt-in command running (`ONNI_MANAGER_ASSIST=1`) adds; zero cost while it is off. */
export const MANAGER_ASSIST_COMMANDS_EXTRA_CHARS = 300;
/** Project memory: the file's own byte cap plus its two header/footer lines. */
export const MANAGER_MEMORY_PROMPT_MAX_CHARS = MANAGER_MEMORY_MAX_BYTES + 100;
/** The tree plan's block. */
export const MANAGER_PLAN_PROMPT_MAX_CHARS = 1_800;
/** The worker history block: four formatter-capped lines and its heading. */
export const MANAGER_SCORECARD_PROMPT_MAX_CHARS = 800;
/** Slack for the blocks that grow with live data (budget line, warnings). */
export const MANAGER_PROMPT_RESERVE_CHARS = 1_000;

export const PROMPT_MAX_CHARS =
  MANAGER_PROMPT_BASE_MAX_CHARS +
  MANAGER_CAPABILITIES_MAX_CHARS +
  MANAGER_COMMANDS_MAX_CHARS +
  MANAGER_EXCHANGE_COMMANDS_EXTRA_CHARS +
  MANAGER_EXCHANGE_PROMPT_MAX_CHARS +
  MANAGER_MEMORY_PROMPT_MAX_CHARS +
  MANAGER_PLAN_PROMPT_MAX_CHARS +
  MANAGER_SCORECARD_PROMPT_MAX_CHARS +
  MANAGER_PROMPT_RESERVE_CHARS;

import type { AgentPermissionLevel } from '@onni/contract';
import {
  ANTIGRAVITY_WORKER_COMMANDS,
  commandGrants,
  discoverTaskTestCommands,
  discoverVerifyCommands,
  effectiveAntigravityLevel,
} from '../core/antigravity-permissions.ts';
import type { RunRecord } from '../runs/store.ts';
import { loadWorkspaceConfig } from '../workspace/config.ts';
import { DEFAULT_ALLOWED_TOOLS, stepKind, type WorkflowStepDef } from '../workflows/types.ts';

/**
 * `onni task heavy -- <command>` must never become a way around a seat's command allowlist.
 * Some seats are restricted by the backend itself: Claude gets `Bash(<prefix>:*)` from a step's
 * `bashAllowlist` (or no Bash at all when its tool list omits it), and Antigravity at `allow-rules`
 * gets exact-line `command(<line>)` grants (git inspection + the step's check commands + discovered
 * scripts). The engine re-checks every heavy command against the SAME rules before granting a slot:
 * a restricted run may only wrap a command it was already allowed to run, and a read-only seat is
 * refused. Seats with no backend allowlist (codex, cursor, ACP backends) run anything.
 */

export type HeavyCommandDecision = { allowed: true } | { allowed: false; reason: string };

/**
 * Shell operators and cmd.exe-expanded/reserved characters: a restricted seat may only wrap a
 * plain allowed command line, because the approved text must be exactly what the shell executes.
 */
const RESTRICTED_COMMAND_FORBIDDEN = /[;&|<>`\n\r%^!"]|\$\(/;

/** A shell command matches a Claude-style prefix allowlist (`Bash(<prefix>:*)`). */
export function matchesCommandPrefixes(command: string, allowed: readonly string[]): boolean {
  const raw = command.trim();
  if (!raw) return false;
  for (const entry of allowed) {
    const line = entry.trim();
    if (!line) continue;
    if (raw === line || raw.startsWith(`${line} `)) return true;
  }
  return false;
}

/**
 * The allowlist a Claude-style seat is told about, plus the wrapped form of each allowed check
 * command so `onni task heavy -- <allowed>` stays usable for an allowlisted seat. The engine still
 * re-validates the inner command (see `heavyCommandDecision`).
 */
export function wrappedHeavyAllowlist(allowlist: readonly string[] | undefined): string[] | undefined {
  if (!allowlist || allowlist.length === 0) return undefined;
  const out = new Set<string>();
  for (const raw of allowlist) {
    const line = raw.trim();
    if (!line) continue;
    out.add(line);
    out.add(`onni task heavy -- ${line}`);
    out.add(`node "$ONNI_BIN" task heavy -- ${line}`);
  }
  return [...out];
}

/** The agent step a run is executing (its `bashAllowlist` / `allowedTools` live per step). */
export function heavyRunStep(run: Pick<RunRecord, 'workflowDef' | 'currentStepId'>): WorkflowStepDef | undefined {
  const steps = run.workflowDef?.steps ?? [];
  const current = run.currentStepId ? steps.find((step) => step.id === run.currentStepId) : undefined;
  // A synthetic `continue-N` step is not in the definition: Continue resolves the tail agent step
  // (continuation.ts toolsStep), so the heavy check resolves the same one.
  return current ?? [...steps].reverse().find((step) => stepKind(step) === 'agent');
}

function runBackend(run: Pick<RunRecord, 'runner'>, step: WorkflowStepDef | undefined): string {
  return step?.runner ?? run.runner ?? 'claude';
}

/** Every exact command line an Antigravity run at `allow-rules` was granted. */
export function antigravityAllowedCommands(
  run: Pick<RunRecord, 'task' | 'worktreePath' | 'dispatch'>,
  step: WorkflowStepDef | undefined,
  cwd: string | undefined,
): string[] {
  const dir = run.worktreePath ?? cwd;
  // Same filter as the direct grants: a line `commandGrants` drops is never granted, and so must
  // never be allowed through `heavy` either.
  const lines = [
    ...ANTIGRAVITY_WORKER_COMMANDS,
    ...(step?.bashAllowlist ?? []),
    ...(run.dispatch?.parentRunId ? discoverTaskTestCommands(dir, run.task) : []),
    ...discoverVerifyCommands(dir),
  ];
  return [...new Set(lines.map((line) => line.trim()).filter((line) => line && commandGrants([line]).length > 0))];
}

/**
 * Pure decision for one requested inner command. `opts.antigravityLevel` is the effective level
 * for the run (the async resolver below computes it from the workspace config).
 */
export function heavyCommandDecision(
  run: Pick<RunRecord, 'task' | 'worktreePath' | 'dispatch' | 'readOnly' | 'runner' | 'workflowDef' | 'currentStepId'>,
  command: string,
  opts: { antigravityLevel?: AgentPermissionLevel; cwd?: string } = {},
): HeavyCommandDecision {
  const requested = command.trim();
  if (!requested) return { allowed: false, reason: 'no command was given' };
  if (run.readOnly === true) {
    return { allowed: false, reason: 'this task is read-only — it may not run shell commands' };
  }
  const step = heavyRunStep(run);
  const backend = runBackend(run, step);
  if (backend === 'claude') {
    const tools = step?.allowedTools ?? DEFAULT_ALLOWED_TOOLS;
    if (!tools.includes('Bash')) {
      return { allowed: false, reason: "this task's tool list does not include Bash — it may not run shell commands" };
    }
    const allow = (step?.bashAllowlist ?? []).map((line) => line.trim()).filter(Boolean);
    if (allow.length === 0) return { allowed: true };
    if (RESTRICTED_COMMAND_FORBIDDEN.test(requested)) {
      return { allowed: false, reason: 'this task may run only its allowlisted commands, without shell operators' };
    }
    if (matchesCommandPrefixes(requested, allow)) return { allowed: true };
    return {
      allowed: false,
      reason: `command "${requested.slice(0, 120)}" is not allowed for this task; allowed prefixes: ${allow.slice(0, 8).join(', ')}`,
    };
  }
  if (backend === 'antigravity') {
    const level = opts.antigravityLevel ?? 'files-only';
    if (level === 'bypass') return { allowed: true };
    if (level === 'files-only') {
      return { allowed: false, reason: 'this antigravity task is files-only — it may not run shell commands' };
    }
    const allow = antigravityAllowedCommands(run, step, opts.cwd);
    if (RESTRICTED_COMMAND_FORBIDDEN.test(requested)) {
      return { allowed: false, reason: 'this task may run only its granted commands, without shell operators' };
    }
    if (allow.includes(requested)) return { allowed: true };
    return {
      allowed: false,
      reason: `command "${requested.slice(0, 120)}" is not allowed for this task; allowed commands: ${allow.slice(0, 8).join(', ')}`,
    };
  }
  // codex, cursor and the ACP backends have no command allowlist at launch — the seat is unrestricted.
  return { allowed: true };
}

/**
 * Resolve Antigravity's effective permission level for this run (same rule its launch uses:
 * unattended runs never get `bypass` unless the owner opted in) and decide.
 */
export async function resolveHeavyCommandDecision(
  run: Pick<RunRecord, 'task' | 'worktreePath' | 'dispatch' | 'readOnly' | 'runner' | 'workflowDef' | 'currentStepId' | 'autonomous'>,
  command: string,
  opts: { cwd?: string } = {},
): Promise<HeavyCommandDecision> {
  const step = heavyRunStep(run);
  if (runBackend(run, step) !== 'antigravity') return heavyCommandDecision(run, command, opts);
  const config = await loadWorkspaceConfig().catch(() => null);
  const unattended = run.autonomous === true || run.dispatch?.parentRunId !== undefined;
  const { level } = effectiveAntigravityLevel(
    config?.agentPermissions.antigravity,
    unattended,
    Boolean(run.dispatch?.parentRunId),
    config?.agentPermissions.antigravityUnattendedBypass,
  );
  return heavyCommandDecision(run, command, { ...opts, antigravityLevel: level });
}

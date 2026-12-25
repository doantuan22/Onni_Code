#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectEnvironment } from './core/backend-detect.ts';
import {
  ProviderAuthService,
  providerAuthChecksDisabled,
} from './core/provider-auth.ts';
import { applyProviderEnablement } from './core/provider-availability.ts';
import type { RunnerId } from './core/agent-runner.ts';
import { ensureDataGitignore } from './data-gitignore.ts';
import { pruneOrphans, sweepVerifyBaselines } from './git-worktree.ts';
import { getRepoInfo } from './server/git.ts';
import { DEFAULT_WORKTREE_RETENTION, loadConfig, resolveWorktreeRetention } from './config.ts';
import { reclaimWorktrees } from './runs/retention.ts';
import { armRepoHandle } from './runs/arm-repo-handle.ts';
import { RunStore } from './runs/store.ts';
import { RunManager } from './workflows/run.ts';
import { resolveTrackerAgentEnv } from './server/tracker/agent-credentials.ts';
import { loadWorkflows } from './workflows/load.ts';
import { resolveCapabilities } from './server/capabilities.ts';
import { startServer, WorkspaceEventBus } from './server/server.ts';
import { registerServeFatalHandlers } from './server/fatal-handlers.ts';
import { openUrlCommand } from './server/open-url.ts';
import {
  ProviderRuntimeAuthObserver,
  recoverWithProviderRuntimeAuthObservation,
} from './server/provider-auth-runtime.ts';
import {
  providersRequiredByWorkflow,
  unavailableProviderMessage,
  withSelectedAccounts,
} from './server/provider-action-gate.ts';
import { runsFromCheckout } from './self-update/layout.ts';
import { devVersion } from './self-update/semver.ts';
import { runSelfUpdateCommand } from './self-update/cli.ts';
import { initWorkspace } from './workspace/boot.ts';
import { loadWorkspaceConfig } from './workspace/config.ts';
import { runProjectsCommand } from './workspace/projects-cli.ts';
import { WorkspaceSemaphore } from './workspace/semaphore.ts';
import { runTaskCommand } from './dispatch/task-cli.ts';
import { runSkillCommand } from './mcp/skill-cli.ts';
import { runAutomationCommand } from './automations/automation-cli.ts';
import { apiOrigin, pickPort } from './api-origin.ts';
import { runRunsCommand } from './runs/runs-cli.ts';
import type { RunLimitsRequest } from '@onni/contract';
import { runStopCommand } from './runs/stop-cli.ts';
import { limitsFromFlags } from './runs/limits-cli.ts';
import { parseRosterFlags, startManagedRun } from './runs/roster-cli.ts';

import { runTrackerConnectionsCommand } from './server/tracker/connections-cli.ts';
import { runSecretsCommand } from './workspace/secrets-cli.ts';
import { launchPageUrl } from './cockpit-address.ts';

const HELP = `onni — local cockpit for AI agent tasks in your repo

Usage:
  onni                     start the cockpit (server + GUI) for the current repo
  onni run "<task>"        run a task headless in the terminal
  onni task <create|report|list>  dispatch or report from inside a running task (ONNI_DISPATCH=0 turns it off)
  onni automation <add|create|check|run|list|…>  create and manage automations (GitHub polls, schedules) on a running cockpit
  onni skill <tool>       run a skill tool in this checkout (onni skill --help)
  onni runs list           list a running cockpit's tasks from a shell (ONNI_API_URL=http://127.0.0.1:4321)
  onni init                scaffold .ai/onni/ (example workflow + skill)
  onni projects            list the projects this cockpit serves
                            (also: projects add [<dir>] · projects remove <id>)
  onni tracker-connections <list|remove ID>  inspect or delete local project credentials
  onni secrets <list|set NAME|unset NAME>  this project's secrets (--workspace: the user's)
                            (set reads the value from stdin; agents never receive them)
  onni link [<dir>]        run a onni checkout/worktree (default: cwd) as a version — a
                            link, not a copy, so rebuilds are live (--use to switch to it now);
                            the desktop app runs it after a restart or from Onni ▸ Versions
  onni unlink <id|dir>     forget a linked checkout (the checkout itself is untouched)

Options:
  -p, --port <n>              cockpit port (default 4321)
      --repo <dir>            repo to operate on (default: cwd)
      --workflow <name>       workflow for \`run\` (default: quick-task)
      --model <model>         model override for \`run\`
      --no-open               don't open the browser
      --bind-host <host>      host the cockpit binds (default 127.0.0.1). onni has NO
                              built-in auth — never expose this publicly.
  -h, --help                  show this help

Zero config: uses your logged-in \`claude\` CLI (and \`gh\` for GitHub bits).
Skills live in .ai/skills/, .ai/onni/skills/ and any team skills repos you
configure (none by default — set skillsRepos in .ai/onni/config.json);
workflows in .ai/onni/workflows/.

Manager/workers: onni run "<task>" --manager claude:opus --workers codex,opencode (needs a running cockpit)
Limits: onni run "<task>" --no-limit, or --limit cost=5,time=120,tokens=5000000,iterations=20
        (default: the workspace setting). onni stop --all cancels every live task.`;

async function main(): Promise<void> {
  if (process.argv[2] === 'tracker-connections') {
    process.exitCode = await runTrackerConnectionsCommand(process.argv.slice(3));
    return;
  }
  // Local-only, like tracker-connections: `set` reads its value from stdin, never argv.
  if (process.argv[2] === 'secrets') {
    process.exitCode = await runSecretsCommand(process.argv.slice(3));
    return;
  }
  // `onni task …` (spec 2026-09-10-dispatch) has its own flags, so it is routed before the
  // cockpit's parser can refuse them. It only talks to an already-running cockpit.
  if (process.argv[2] === 'task') {
    process.exitCode = await runTaskCommand(process.argv.slice(3));
    return;
  }
  // `onni skill …`: the `onni-skills` tools for agents that take no MCP servers. Runs locally.
  if (process.argv[2] === 'skill') {
    process.exitCode = await runSkillCommand(process.argv.slice(3));
    return;
  }
  // `onni automation …` (spec 2026-09-13-automations-from-prompt): same shape, same reason.
  if (process.argv[2] === 'automation') {
    process.exitCode = await runAutomationCommand(process.argv.slice(3));
    return;
  }
  // `onni runs …` (#1080): the read-only twin for a person at a shell, same addressing.
  if (process.argv[2] === 'runs') {
    process.exitCode = await runRunsCommand(process.argv.slice(3));
    return;
  }
  // `onni stop --all` (docs/design/unattended-safety.md §6): the emergency stop, via the running cockpit.
  if (process.argv[2] === 'stop') {
    process.exitCode = await runStopCommand(process.argv.slice(3));
    return;
  }
  const { values, positionals } = parseArgs({
    options: {
      manager: { type: 'string' },
      workers: { type: 'string' },
      'no-limit': { type: 'boolean', default: false },
      limit: { type: 'string' },
      port: { type: 'string', short: 'p', default: '4321' },
      repo: { type: 'string' },
      workflow: { type: 'string' },
      model: { type: 'string' },
      'no-open': { type: 'boolean', default: false },
      'bind-host': { type: 'string' },
      use: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
  });

  if (values.help) {
    console.log(HELP);
    return;
  }

  const command = positionals[0] ?? 'serve';
  const cwd = resolve(values.repo ?? process.cwd());
  const repoInfo = await getRepoInfo(cwd);
  const repoRoot = repoInfo?.root ?? cwd;

  switch (command) {
    case 'serve':
      await serveCommand(repoRoot, Number(values.port), !values['no-open'], values['bind-host']);
      return;
    case 'run':
      {
        let limits;
        try {
          limits = limitsFromFlags({ noLimit: values['no-limit'], limit: values.limit });
        } catch (error) {
          console.error(`onni run: ${error instanceof Error ? error.message : String(error)}`);
          process.exitCode = 2;
          return;
        }
        // `--manager` starts a manager–worker task on a running cockpit (a headless run has no
        // cockpit for the manager's dispatch CLI to reach).
        if (values.manager !== undefined || values.workers !== undefined) {
          try {
            const task = positionals.slice(1).join(' ').trim();
            if (!task) throw new Error('usage: onni run "<task>" --manager <backend[:model]> --workers <backend[:model],…>');
            const roster = parseRosterFlags(values.manager ?? '', values.workers);
            process.exitCode = await startManagedRun({ task, roster, ...(limits ? { limits } : {}), port: values.port });
          } catch (error) {
            console.error(`onni run: ${error instanceof Error ? error.message : String(error)}`);
            process.exitCode = 2;
          }
          return;
        }
        await runCommand(repoRoot, positionals.slice(1).join(' ').trim(), values.workflow, values.model, limits);
      }
      return;
    case 'init':
      initCommand(repoRoot);
      return;
    case 'projects':
      // Registry-only (no server, no HTTP) — see workspace/projects-cli.ts.
      // In single-project mode a listing is a launch-context read: register
      // the boot repo through the normal self-healing path and pin the output
      // to that explicit identity. Mutations are left to their own guards.
      const projectArgs = positionals.slice(1);
      const isList = projectArgs.length === 0 || projectArgs[0] === 'list';
      const bootProjectId = process.env.ONNI_SINGLE_PROJECT === '1' && isList
        ? await initWorkspace(repoRoot)
        : undefined;
      process.exitCode = await runProjectsCommand(projectArgs, { defaultRoot: repoRoot, bootProjectId });
      return;
    case 'link':
    case 'unlink':
      // Managed layout: no server, no repo — only ~/.onni.
      process.exitCode = await runSelfUpdateCommand(command, positionals.slice(1), {
        use: Boolean(values.use),
      });
      return;
    default:
      console.error(`unknown command: ${command}\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

// ---- serve -----------------------------------------------------------------

async function serveCommand(
  repoRoot: string,
  preferredPort: number,
  openBrowser: boolean,
  bindHost?: string,
): Promise<void> {
  const bootProjectId = await initWorkspace(repoRoot);
  // ONE workspace semaphore for the whole process (spec 2026-07-20, step 2.5):
  // the boot manager and every lazily-built project context count their runs
  // against the same `resources.maxParallel`. The boot refresh() below is the
  // cache hook's first call; PUT /api/workspace/config (step 2.7) re-fires it.
  const semaphore = new WorkspaceSemaphore();
  await semaphore.refresh();
  // keepLive + recover() (#367): runs that were queued/running/waiting when
  // the previous process exited are re-queued or resumed instead of failed.
  const store = openStore(repoRoot, { keepLive: true });
  const providerAuth = new ProviderAuthService();
  const manager = new RunManager(store, repoRoot, {
    semaphore,
    projectId: bootProjectId,
    resolveTrackerEnv: resolveTrackerAgentEnv,
    usableProviders: () => {
      const rows = providerAuth.peekStatus();
      const usable = new Set<RunnerId>();
      for (const row of rows?.providers ?? []) {
        if (row.status === 'connected' && row.enabled !== false) usable.add(row.provider);
      }
      return usable;
    },
  });
  let httpServer: ReturnType<typeof startServer> | null = null;
  let stopping = false;
  // Owned lifecycle scripts drain first; then the store flushes.
  const shutdown = () => {
    if (stopping) process.exit(0); // a second Ctrl-C never waits on scripts
    stopping = true;
    store.flush({ pretty: true }); // before the drain too: a second Ctrl-C must not lose run state
    void (httpServer?.shutdownLifecycle() ?? manager.lifecycle.shutdown())
      .catch((error: unknown) => {
        console.error('onni: lifecycle shutdown failed', error);
        process.exitCode = 1;
      })
      .then(() => {
        store.flush({ pretty: true });
      })
      .finally(() => process.exit(process.exitCode ?? 0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  registerServeFatalHandlers({
    flushStore: () => store.flush({ pretty: true }),
    shutdown: () => {
      process.exitCode = 1;
      return httpServer?.shutdownLifecycle() ?? manager.lifecycle.shutdown();
    },
  });
  const workspaceEvents = new WorkspaceEventBus();
  const providerRuntimeAuth = new ProviderRuntimeAuthObserver(providerAuth, (status) => {
    workspaceEvents.emit('provider-status', status);
  });
  // Shown on health and the banner; update checks compare the raw version.
  const version = shownVersion();

  const checks = await detectEnvironment();
  const repo = await getRepoInfo(repoRoot);

  // Startup reconcile (spec 006): sweep worktrees whose run no longer exists.
  if (repo) {
    const baselineSweep = await sweepVerifyBaselines(repoRoot).catch(() => ({ removed: [], leftBehind: [] }));
    if (baselineSweep.removed.length > 0) {
      console.log(`  cleaned ${baselineSweep.removed.length} stale verify baseline worktree(s)`);
    }
    if (baselineSweep.leftBehind.length > 0) {
      console.warn(`  could not safely remove ${baselineSweep.leftBehind.length} stale verify baseline worktree(s)`);
    }
    const orphans = await pruneOrphans(repoRoot, new Set(store.listRuns().map((r) => r.id)), async id => !store.mayOwnWorktree(id) && manager.lifecycle.allowOrphanPrune(id)).catch(
      () => [] as string[],
    );
    if (orphans.length > 0) {
      console.log(`  cleaned ${orphans.length} orphaned worktree(s): ${orphans.map((id) => id.slice(0, 8)).join(', ')}`);
    }
    // Merged worker branches of finished manager trees (a sweep the last process did not get to).
    const merged = await manager.cleanupWorkerBranches().catch(() => [] as string[]);
    if (merged.length > 0) {
      console.log(`  deleted ${merged.length} merged worker branch(es): ${merged.map((id) => id.slice(0, 8)).join(', ')}`);
    }
    // Count-based worktree retention (#483): reclaim finished worktrees beyond
    // the keep-limit (directory only — `onni/<id8>` branch kept, so recoverable).
    // Best-effort; never blocks boot.
    const keep = await resolveWorktreeRetention(repoRoot).catch(() => DEFAULT_WORKTREE_RETENTION);
    const reclaimed = await reclaimWorktrees(repoRoot, store, keep, {lifecycle: manager.lifecycle}).catch(() => [] as string[]);
    if (reclaimed.length > 0) {
      console.log(`  reclaimed ${reclaimed.length} old worktree(s), branch kept: ${reclaimed.map((id) => id.slice(0, 8)).join(', ')}`);
    }
  }

  const recovered = store
    .listRuns()
    .filter((r) => ['queued', 'waiting', 'running'].includes(r.status)).length;
  await recoverWithProviderRuntimeAuthObservation(
    store,
    () => manager.recover(),
    providerRuntimeAuth,
  );
  if (recovered > 0) console.log(`  recovered ${recovered} run(s) from the previous session`);

  const port = await pickPort(preferredPort, bindHost);
  // SECURITY: onni executes agents. A non-loopback bind exposes that box to
  // whatever can reach the interface, and onni itself has NO auth — it is only
  // for a deliberate hosted setup where a reverse proxy in front provides TLS +
  // auth. Say so, loudly, every start.
  if (bindHost && !['127.0.0.1', 'localhost', '::1'].includes(bindHost)) {
    console.log(
      `\n  ⚠ binding ${bindHost}:${port} — onni has no built-in auth.\n` +
        `    Only do this behind a reverse proxy that enforces authentication,\n` +
        `    and make sure this interface is not reachable from the internet.\n`,
    );
  }
  // Where a dispatched agent's `onni task` CLI reaches this cockpit (spec 2026-09-10-dispatch).
  // Set before the first run can start, read by every manager's `agentEnv` while dispatch is on.
  process.env.ONNI_API_URL = apiOrigin(bindHost, port);
  process.env.ONNI_BIN = resolve(process.argv[1] ?? fileURLToPath(import.meta.url));
  httpServer = startServer({
    repoRoot,
    store,
    manager,
    version,
    bootProjectId,
    semaphore,
    bindHost,
    providerAuth,
    providerRuntimeAuth,
    workspaceEvents,
  }, port);
  httpServer.once('listening', () => manager.lifecycle.start());
  const url = `http://localhost:${port}`;

  console.log(`\n  onni v${version} — ${repoRoot}`);
  console.log(`  ${repo ? `branch ${repo.branch}` : 'not a git repository (tasks run in place, one at a time; repo view is empty)'}`);
  for (const check of checks) {
    const mark = check.available ? '✓' : '✗';
    const detail = check.available ? (check.version ?? 'ok') : (check.hint ?? 'missing');
    console.log(`  ${mark} ${check.name.padEnd(6)} ${detail}`);
  }
  if (port !== preferredPort) console.log(`  (port ${preferredPort} was busy — using ${port})`);
  console.log(`\n  cockpit → ${url}\n`);

  // A supervisor that names itself (the desktop shell sets ONNI_SUPERVISOR_PID) may die without
  // a chance to kill us — a force-quit, a crash. Nobody would find a headless cockpit still
  // holding the port, so follow the parent down: `kill(pid, 0)` only probes for existence.
  const supervisorPid = Number(process.env.ONNI_SUPERVISOR_PID);
  if (Number.isInteger(supervisorPid) && supervisorPid > 0) {
    // Two independent signals, because either alone has a hole: `kill(pid, 0)` still succeeds
    // for an unreaped zombie or a reused pid, and the shell exec's us so our parent IS the
    // supervisor — when it dies we are re-parented to pid 1.
    //
    // Re-parenting only speaks when we HAD a parent to lose. A cockpit already at ppid 1 on
    // boot — a detached launchd/systemd supervisor that still sets ONNI_SUPERVISOR_PID — would
    // otherwise read its own starting state as "the supervisor is gone" on the first tick and
    // shut down two seconds after it came up. There, `kill(pid, 0)` is the only honest signal.
    const initialPpid = process.ppid;
    const watchesReparenting = initialPpid > 1;
    setInterval(() => {
      // `!== initialPpid` already covers re-parenting to 1, because `watchesReparenting` means
      // we did not start there.
      let gone = watchesReparenting && process.ppid !== initialPpid;
      if (!gone) {
        try {
          process.kill(supervisorPid, 0);
        } catch (error) {
          // Only "no such process" means gone. EPERM is a supervisor that EXISTS under another
          // uid — reading that as dead would shut a healthy cockpit down.
          gone = (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      }
      if (!gone) return;
      try {
        process.stderr.write('  supervisor is gone — shutting down\n');
      } catch {
        // A closed stderr must not prevent draining scripts.
      }
      shutdown();
    }, 2_000).unref();
  }

  // Open the browser only once the server actually answers, so the first
  // paint is the cockpit and never a connection error.
  if (openBrowser) {
    const healthy = await waitForHealth(`${url}/api/v1/health`, 5_000);
    if (healthy) openUrl(launchPageUrl(url));
  }
}

async function waitForHealth(healthUrl: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(healthUrl);
      if (res.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

// ---- run (headless) ----------------------------------------------------------

async function runCommand(
  repoRoot: string,
  task: string,
  workflowName: string | undefined,
  model: string | undefined,
  limits?: RunLimitsRequest,
): Promise<void> {
  if (!task) {
    console.error('usage: onni run "<task>" [--workflow name] [--model model] [--no-limit | --limit cost=5,time=120,tokens=5000000,iterations=20]');
    process.exitCode = 1;
    return;
  }
  await initWorkspace(repoRoot);
  const { workflows, issues } = await loadWorkflows(repoRoot);
  for (const issue of issues) console.error(`! skipped ${issue.path}: ${issue.message}`);
  const name = workflowName ?? 'quick-task';
  const workflow = workflows.find((w) => w.name === name);
  if (!workflow) {
    console.error(`unknown workflow: ${name} (available: ${workflows.map((w) => w.name).join(', ')})`);
    process.exitCode = 1;
    return;
  }

  const providerAuth = new ProviderAuthService();
  const requiredProviders = providersRequiredByWorkflow(
    workflow,
    (await loadConfig(repoRoot)).defaultRunner,
  );
  if (requiredProviders.length > 0 && !providerAuthChecksDisabled()) {
    const [discovered, workspace] = await Promise.all([
      providerAuth.status(),
      loadWorkspaceConfig(),
    ]);
    const blocked = unavailableProviderMessage(
      requiredProviders,
      await withSelectedAccounts(
        applyProviderEnablement(discovered, workspace.disabledProviders),
        requiredProviders,
        { repoRoot },
        providerAuth,
      ),
    );
    if (blocked) {
      console.error(blocked);
      process.exitCode = 1;
      return;
    }
  }

  const store = openStore(repoRoot);
  // Headless tasks still appear in the cockpit later, so persist the same
  // task-local recovery event when a credential expires after the preflight.
  const providerRuntimeAuth = new ProviderRuntimeAuthObserver(providerAuth, () => {});
  providerRuntimeAuth.watch(store);
  // Headless runs enforce the same workspace-level cap/memory limit (step
  // 2.5) — one refreshed semaphore, even with just one manager in play.
  const semaphore = new WorkspaceSemaphore();
  await semaphore.refresh();
  const manager = new RunManager(store, repoRoot, { semaphore });
  let shuttingDown = false;
  const shutdown = (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void manager.lifecycle.shutdown().then(() => process.exit(exitCode)).catch((error: unknown) => {
      console.error('onni: lifecycle shutdown failed', error);
      process.exit(1);
    });
  };
  const interrupt = () => shutdown(130);
  const terminate = () => shutdown(143);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);

  store.on('event', ({ event }) => {
    switch (event.type) {
      case 'text':
        console.log(String(event.text ?? ''));
        break;
      case 'tool-call':
        console.log(`  → ${String(event.tool)} ${previewJson(event.input)}`);
        break;
      case 'tool-result':
        console.log(`  ← ${firstLine(String(event.result ?? ''))}`);
        break;
      case 'check-output':
        console.log(String(event.text ?? ''));
        break;
      case 'step-start':
        console.log(`\n── step: ${String(event.name)} ${Number(event.iteration) > 1 ? `(attempt ${event.iteration})` : ''}`);
        break;
      case 'note':
      case 'lifecycle':
        console.log(`  · ${String(event.message ?? '')}`);
        break;
      case 'error':
        console.error(`  ✗ ${String(event.message ?? '')}`);
        break;
    }
  });

  const run = manager.startRun(workflow, { task, model, ...(limits ? { limits } : {}) });
  // `review` is terminal here too (spec 009) — headless runs must not hang on
  // the GUI's review gate; the diff waits on the task branch/cockpit instead.
  const final = await new Promise<string>((resolveStatus) => {
    store.on('run', (r) => {
      if (r.id !== run.id) return;
      if (r.worktreeLifecycle?.needsAttention) {
        console.error(`Worktree scripts need attention — operation ${r.worktreeLifecycle.activeOperationId ?? '?'}; open Worktrees settings in the cockpit to recover.`);
        resolveStatus('failed');
      } else if (['done', 'review', 'failed', 'cancelled'].includes(r.status)) resolveStatus(r.status);
    });
  });
  store.flush({ pretty: true });
  const record = store.getRun(run.id);
  if (final === 'review') {
    console.log(`\n  changes ready for review on branch ${record?.branch ?? '?'} — inspect them in the cockpit: onni`);
  }
  console.log(`\nrun ${final} — ${record?.tokensUsed ?? 0} tokens — details in the cockpit: onni`);
  await manager.lifecycle.shutdown();
  manager.dispose();
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', terminate);
  process.exitCode = final === 'done' || final === 'review' ? 0 : 1;
}

// ---- init --------------------------------------------------------------------

function initCommand(repoRoot: string): void {
  const workflowsDir = join(repoRoot, '.ai/onni', 'workflows');
  const skillsDir = join(repoRoot, '.ai/onni', 'skills');
  mkdirSync(workflowsDir, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });

  const examples: Array<{ path: string; content: string }> = [
    {
      path: join(workflowsDir, 'fix-and-verify.yaml'),
      content: `name: fix-and-verify
description: Implement the task, then run your test command; on failure the agent retries with the failing output.
steps:
  - id: implement
    name: Implement
    prompt: "{{task}}"
  - id: verify
    name: Verify
    command: "echo 'replace me with: npm test / yarn test / pytest'"
    onFail:
      retry: implement
      max: 2
`,
    },
    {
      path: join(skillsDir, 'project-conventions.md'),
      content: `---
name: project-conventions
description: House rules the agent should follow in this repo.
---

# Project conventions

- Describe your stack, style and testing conventions here.
- Reference this skill from a workflow step via \`skill: project-conventions\`.
`,
    },
  ];

  for (const example of examples) {
    if (existsSync(example.path)) {
      console.log(`  = ${example.path} (exists, left untouched)`);
    } else {
      writeFileSync(example.path, example.content, 'utf8');
      console.log(`  + ${example.path}`);
    }
  }
  ensureDataGitignore(repoRoot);
  console.log('\nDone. Start the cockpit with: onni');
}

// ---- helpers -----------------------------------------------------------------

function openStore(repoRoot: string, opts?: { keepLive?: boolean }): RunStore {
  const dataDir = join(repoRoot, '.ai/onni');
  const store = RunStore.open(dataDir, opts);
  // Repo-scope the referenced tier (#945) — see `armRepoHandle`. Background, never awaited: a
  // `gh`-less or offline machine keeps working exactly as it did, just unscoped.
  armRepoHandle(store, repoRoot);
  ensureDataGitignore(repoRoot);
  return store;
}

/** The running version as shown: `-dev` when the code is a source checkout, linked or not. */
function shownVersion(): string {
  const version = readOwnVersion();
  return runsFromCheckout(resolve(process.argv[1] ?? fileURLToPath(import.meta.url))) ? devVersion(version) : version;
}

function readOwnVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function openUrl(url: string): void {
  const launch = openUrlCommand(url);
  if (!launch) return;
  try {
    // On Windows `detached: true` replaces `CREATE_NO_WINDOW` with `DETACHED_PROCESS` in libuv,
    // which can flash a console window; `unref()` already detaches the opener from Node's event loop.
    const child = spawn(launch.bin, launch.args, {
      stdio: 'ignore',
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    // A missing opener (e.g. no `xdg-open` on a headless Linux VPS) surfaces
    // asynchronously as an 'error' event, NOT a synchronous throw — without a
    // listener Node promotes it to an unhandled error and hard-crashes the whole
    // process, even though the cockpit is already serving. Swallow it: the URL is
    // printed above, so a browser-less host just doesn't auto-open.
    child.on('error', () => {});
    child.unref();
  } catch {
    // the printed URL is enough
  }
}

function previewJson(input: unknown): string {
  try {
    const s = JSON.stringify(input);
    return s.length > 120 ? `${s.slice(0, 117)}…` : s;
  } catch {
    return '';
  }
}

function firstLine(s: string): string {
  const line = s.split('\n')[0] ?? '';
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

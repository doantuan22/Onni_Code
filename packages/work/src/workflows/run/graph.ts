import { resolve as resolvePath } from 'node:path';
import type { ContentBlock, RunnerId } from '../../core/agent-runner.ts';
import { autosaveCommit } from '../../git-worktree.ts';
import type { RunRecord, StepState } from '../../runs/store.ts';
import { discoverSkills } from '../../skills.ts';
import type { Skill } from '../../skills.ts';
import { isOfflineSkillClosure, provisionSkills } from '../../skills-provision.ts';
import { getTeamSkillsCached, materializeSkillDir, waitForTeamSkills } from '../../skills-remote.ts';
import { chainStepNote } from '../types.ts';
import type { WorkflowDef, WorkflowStepDef } from '../types.ts';
import { advance, edgeFrom, enterGraph, isExecutableNode, isTerminalAgent, loopBodyIds, nodeToStep } from '../graph.ts';
import type { ExecutableNode, GraphNode, GraphStepResult, GraphTransition, WorkflowGraph } from '../graph.ts';
import { RESTART_CONTINUATION_PROMPT } from './preparation.ts';
import type { PersistedAttachment } from './preparation.ts';
import type { GraphActiveRun, GraphContext } from './internal-types.ts';
import type { StartRunInput } from '../run.ts';

const TEAM_SKILLS_WAIT_MS = 10_000;

  /**
   * Walk a task's compiled steps. Each finished node emits one port; `advance` follows it through
   * loop nodes to the next agent or check, or to the run's end. Returns the run error, or null.
   *
   * A failing check's output is handed to the next agent it reaches (the retry prompt); an agent
   * whose `done` ends the run is the interactive tail; a mid-run `ONNI:ASK` park ends the walk and
   * the settlement in `execute` owns the outcome.
   */
export async function executeGraph(context: GraphContext,
    runId: string,
    state: GraphActiveRun,
    workflow: WorkflowDef,
    graph: WorkflowGraph,
    ctx: {
      input: StartRunInput;
      skills: Skill[];
      emit: (event: { type: string; stepId?: string; [k: string]: unknown }) => void;
      taskBackend: RunnerId;
      extraSystemPrompt: string | undefined;
      startImages: ContentBlock[] | undefined;
      startAttachments: PersistedAttachment[];
      /** The walk so far, when this run is being RESUMED after a restart (`graphState.cursor`). */
      resume?: RunRecord['graphState'];
      /** The agent step a usage limit interrupted (#1300); `resume.cursor` points at it. */
      usageLimitResume?: StepState;
    },
  ): Promise<string | null> {
    const { input, skills, emit, taskBackend, extraSystemPrompt } = ctx;
    let { startImages, startAttachments } = ctx;
    // Resume only onto a node this graph still has; anything else starts the walk afresh.
    const resumeNode = ctx.resume?.cursor
      ? graph.nodes.find((n): n is ExecutableNode => n.id === ctx.resume?.cursor && isExecutableNode(n))
      : undefined;
    const resume = resumeNode ? ctx.resume : undefined;
    const loopCounts = new Map<string, number>(Object.entries(resume?.loops ?? {}));
    // #1300: a v1 check's consumed retries live on its step record (`retriesUsed`), so recovery
    // never depends on the transcript. An older executed check has unknown accounting, so
    // conservatively spend its cap rather than grant retries.
    const checkLoops = new Map<string, string>();
    const checkpoint = context.store.getRun(runId);
    let initializedRetryBudget = false;
    for (const def of workflow.steps) {
      if (!def.command || !def.onFail) continue;
      const loopId = edgeFrom(graph, def.id, 'fail')?.to;
      if (!loopId) continue;
      checkLoops.set(loopId, def.id);
      const rec = checkpoint?.steps.find((candidate) => candidate.id === def.id);
      // A walk resumed after a restart already carries the exact count; only a record with
      // neither falls back to the conservative legacy rule.
      const walked = resume?.loops?.[loopId];
      const legacyExecuted = rec?.retriesUsed === undefined && walked === undefined && (rec?.iterations ?? 0) > 0;
      const used = rec?.retriesUsed ?? walked ?? (legacyExecuted ? def.onFail.max : 0);
      loopCounts.set(loopId, used);
      if (rec?.retriesUsed === undefined) {
        context.store.updateStep(runId, def.id, { retriesUsed: used });
        initializedRetryBudget = true;
      }
      if (legacyExecuted) {
        emit({
          type: 'note', stepId: def.id,
          message: 'check retry accounting unavailable on this older record — no further retries granted',
        });
      }
    }
    if (initializedRetryBudget) context.store.flush();
    let checkFailure: string | null = null;
    /** The last agent failure, for the run error when its `failed` port is unwired (v1 wording). */
    let agentFailure: string | undefined;
    let cursor: string | undefined;
    const persistWalk = () =>
      context.store.updateRun(runId, {
        graphState: {
          loops: Object.fromEntries(loopCounts),
          taken: [],
          ...(cursor ? { cursor } : {}),
        },
      });

    const record = (transitions: GraphTransition[]) => {
      for (const t of transitions) {
        const loop = graph.nodes.find((n) => n.id === t.from && n.type === 'loop');
        if (loop && loop.type === 'loop') {
          const iteration = loopCounts.get(loop.id) ?? 0;
          const check = checkLoops.get(loop.id);
          if (check && t.port === 'repeat') {
            // #1300: commit the consumed retry before another agent can start, even after a crash.
            context.store.updateStep(runId, check, { retriesUsed: iteration });
            context.store.flush();
          }
          emit({
            type: 'note',
            message:
              t.port === 'repeat'
                ? `loop "${loop.name ?? loop.id}" — iteration ${iteration}/${loop.max}${t.to ? `, back to "${t.to}"` : ''}`
                : `loop "${loop.name ?? loop.id}" exhausted after ${loop.max} iterations`,
          });
        }
      }
      persistWalk();
      // A loop going back re-opens every rail step between its target and the node that failed,
      // so the rail reads top-to-bottom truthfully (the v1 loop's rule, kept).
      for (const t of transitions) {
        if (t.port !== 'repeat' || !t.to) continue;
        const into = transitions.find((x) => x.to === t.from);
        if (!into?.from) continue;
        const rail = context.store.getRun(runId)?.steps ?? [];
        const body = loopBodyIds(graph, t.to, into.from);
        for (const r of rail) if (body.has(r.id)) context.store.updateStep(runId, r.id, { status: 'pending' });
      }
    };

    let step: GraphStepResult = resumeNode
      ? { kind: 'node', node: resumeNode, transitions: [] }
      : enterGraph(graph, loopCounts);
    if (resumeNode) {
      const why = ctx.usageLimitResume?.id !== resumeNode.id ? 'a restart'
        : context.autoResumeReasonFor(ctx.usageLimitResume.error) === 'transient' ? 'a temporary provider failure' : 'a usage limit';
      emit({ type: 'note', message: `resuming the workflow at "${resumeNode.name ?? resumeNode.id}" after ${why}` });
    }
    else record(step.transitions);
    while (step.kind === 'node') {
      if (state.cancelled) return null;
      const node = step.node;
      const resuming = resumeNode?.id === node.id && cursor === undefined;
      cursor = node.id;
      persistWalk();
      const kind: 'agent' | 'check' = node.type === 'agent' ? 'agent' : 'check';
      const iteration = (context.store.getRun(runId)?.steps.find((s) => s.id === node.id)?.iterations ?? 0) + 1;
      context.store.updateRun(runId, { currentStepId: node.id });
      context.store.updateStep(runId, node.id, {
        status: 'running',
        iterations: iteration,
        startedAt: new Date().toISOString(),
        finishedAt: undefined,
        error: undefined,
      });
      emit({ type: 'step-start', stepId: node.id, name: node.name ?? node.id, kind, iteration });

      let port: string;
      if (node.type === 'agent') {
        const stepIdx = workflow.steps.findIndex((s) => s.id === node.id);
        const rendered = nodeToStep(node);
        const backend = node.runner ?? taskBackend;
        const failure = await context.runAgentStep(
          runId,
          state,
          rendered,
          input,
          skills,
          checkFailure,
          isTerminalAgent(graph, node.id),
          emit,
          startImages,
          taskBackend,
          extraSystemPrompt,
          stepIdx >= 0 ? chainStepNote(workflow.steps, stepIdx) : undefined,
          startAttachments,
          resuming && ctx.usageLimitResume?.id === node.id
            ? {
                ...(context.resumableBackends.has(backend) ? { resumeSessionId: ctx.usageLimitResume.sessionId } : {}),
                usageLimitResume: ctx.usageLimitResume,
              }
            : resuming
              ? resumeInterruptedAgent(context, runId, node, backend, rendered)
              : undefined,
        );
        startImages = undefined;
        startAttachments = [];
        checkFailure = null;
        if (state.cancelled) return null;
        if (state.askPark) {
          if (state.askPark === 'abandoned') context.finishStep(runId, node.id, 'done', undefined, emit);
          return null;
        }
        // Preserve the v1 safety bound on an ordinary terminal wait: session closure caused by
        // inactivity is not evidence that the task completed. The review-gate path remains a
        // needs-you state with its changes available to the user.
        if (await context.idleClosedFails(runId, state)) {
          const error = context.inactivityFailureMessage(runId, state);
          context.finishStep(runId, node.id, 'failed', error, emit);
          return error;
        }
        if (failure) {
          context.finishStep(runId, node.id, 'failed', failure, emit);
          agentFailure = failure;
          port = 'failed';
        } else {
          context.finishStep(runId, node.id, 'done', undefined, emit);
          port = 'done';
        }
      } else {
        const rendered = nodeToStep(node);
        // Check commands are allowed to generate tracked output, but that output
        // is verification residue rather than agent work. Save the agent's state
        // before the command, then keep the command's changed paths excluded from
        // later autosaves while leaving those files dirty for inspection.
        const checkpoint =
          state.cwd === context.repoRoot
            ? 'nothing-to-do'
            : await autosaveCommit(
                state.cwd,
                'turn end',
                await context.currentCheckExclusions(state.cwd, state.autosaveExcludedPaths),
              );
        const checkpointSafe = checkpoint === 'committed' || checkpoint === 'nothing-to-do';
        state.autosaveCheckpointBlocked = !checkpointSafe;
        if (checkpointSafe) context.autosaveCheckpointBlockedRuns.delete(runId);
        else context.autosaveCheckpointBlockedRuns.add(runId);
        let checkResult: { ok: boolean; output: string; exitCode: number };
        state.checkInProgress = true;
        try {
          checkResult = await context.runCheckStep(runId, state, rendered, emit);
        } finally {
          if (checkpointSafe && state.cwd !== context.repoRoot) {
            await context.captureCheckArtifacts(state.cwd, state.autosaveExcludedPaths);
          }
          // Keep the periodic timer fenced until the ownership snapshot is complete;
          // captureCheckArtifacts yields while reading git status.
          state.checkInProgress = false;
        }
        const { ok, output, exitCode } = checkResult;
        if (state.cancelled) return null;
        if (ok) {
          context.finishStep(runId, node.id, 'done', undefined, emit);
          port = 'pass';
        } else {
          // The output goes into the next agent prompt — to the agent's model provider — so it is
          // scrubbed like an event is: host secrets, this run's registered secrets (project
          // secrets included) and token patterns. Strictly narrowing, for every workflow.
          checkFailure = context.store.redactRunText(runId, output);
          if (node.retryOn?.length && !node.retryOn.includes(exitCode)) {
            const codes = node.retryOn.join(', ');
            const error = `check "${node.id}" exited ${exitCode}, which onFail.retryOn (${codes}) does not retry`;
            emit({
              type: 'note',
              stepId: node.id,
              message: `check exited ${exitCode} — not retried (onFail.retryOn: ${codes})`,
            });
            context.finishStep(runId, node.id, 'failed', `\`${rendered.command}\` exited ${exitCode}`, emit);
            return error;
          }
          context.finishStep(runId, node.id, 'failed', `\`${rendered.command}\` exited non-zero`, emit);
          port = 'fail';
        }
      }

      step = advance(graph, node.id, port, loopCounts);
      record(step.transitions);
      // Nodes about to run again go back to pending so the rail reads truthfully.
      if (step.kind === 'node') context.store.updateStep(runId, step.node.id, { status: 'pending' });
    }

    cursor = undefined;
    persistWalk();
    if (step.status === 'success') return null;
    // An unwired failure port: say what failed, in the words the v1 loop always used.
    const last = step.transitions[step.transitions.length - 1];
    const from = graph.nodes.find((n) => n.id === last?.from);
    if (from?.type === 'agent') return `step "${from.id}" failed: ${agentFailure ?? 'failed'}`;
    if (from?.type === 'check') return `check "${from.id}" failed`;
    if (from?.type === 'loop') {
      const into = step.transitions.find((t) => t.to === from.id);
      const source = graph.nodes.find((n) => n.id === into?.from);
      return source?.type === 'check'
        ? `check "${source.id}" failed after ${from.max + 1} attempts`
        : `loop "${from.name ?? from.id}" exhausted after ${from.max} iterations`;
    }
    return `node "${last?.from ?? '?'}" ended on "${last?.port ?? '?'}" with nothing wired`;
  }

  /** What a session has cost so far: the steps that ran it. A resumed claude process reports the session's
   *  cumulative total, so its runner subtracts this to emit only new spend (Q1). */
export function sessionCostUsd(context: GraphContext, runId: string, sessionId: string): number {
    return (context.store.getRun(runId)?.steps ?? [])
      .filter((step) => step.sessionId === sessionId)
      .reduce((sum, step) => sum + (step.costUsd ?? 0), 0);
  }

  /**
   * Graph hooks for the agent node a restart interrupted: reopen its OWN session and tell it the
   * process restarted, when the backend can resume. Otherwise the node simply runs again.
   */
export function resumeInterruptedAgent(context: GraphContext,
    runId: string,
    node: Extract<GraphNode, { type: 'agent' }>,
    backend: RunnerId,
    rendered: WorkflowStepDef,
  ): { resumeSessionId?: string } | undefined {
    const own = context.store.getRun(runId)?.steps.find((s) => s.id === node.id)?.sessionId;
    if (!own || !context.resumableBackends.has(backend)) return undefined;
    rendered.prompt = RESTART_CONTINUATION_PROMPT;
    return { resumeSessionId: own };
  }

  /**
   * Install the named skills and every companion they name into the run's cwd (skills-provision.ts).
   * Legacy/unresolved companions retain the bounded team wait; complete explicit local closures skip it.
   * Refreshes `state.skills` so expansion sees the same catalog. Never throws.
   */
export async function provisionTaskSkills(context: GraphContext,
    state: GraphActiveRun,
    wantedSkills: { stepSkill?: string; slash?: string },
  ): Promise<string[]> {
    const stepSkill = wantedSkills.stepSkill?.trim() || undefined;
    const wanted = [...new Set([stepSkill, wantedSkills.slash].filter((name): name is string => Boolean(name)))];
    if (!wanted.length) return [];
    try {
      // Companions resolve against the ungated team list too: curating a skill out of the
      // picker must not break a skill that runs it.
      const catalogOf = (skills: readonly Skill[]): Skill[] => {
        const catalog = [...skills];
        const seen = new Set(catalog.map((s) => s.name));
        for (const skill of getTeamSkillsCached(context.repoRoot)) if (!seen.has(skill.name)) catalog.push(skill);
        return catalog;
      };
      const rootsIn = (catalog: readonly Skill[]) => wanted.flatMap((name) => catalog.filter((s) => s.name === name));
      state.skills = await discoverSkills(context.repoRoot);
      let catalog = catalogOf(state.skills);
      let roots = rootsIn(catalog);
      // An unknown `/name` is most likely a backend's own command (`/compact`): never stall it.
      // A selected step skill may still arrive with the team load, so that one waits.
      if (!roots.length && !stepSkill) return [];
      const inPlace = resolvePath(state.cwd) === resolvePath(context.repoRoot);
      const offline = roots.length === wanted.length && isOfflineSkillClosure(roots, catalog);
      if ((!inPlace || !roots.length) && !offline) {
        // A companion (or the step skill itself) often lives only in the team repo: wait, bounded.
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          waitForTeamSkills(context.repoRoot).catch(() => []),
          new Promise((resolve) => {
            timer = setTimeout(resolve, TEAM_SKILLS_WAIT_MS);
            timer.unref?.();
          }),
        ]);
        clearTimeout(timer);
        state.skills = await discoverSkills(context.repoRoot);
        catalog = catalogOf(state.skills);
        roots = rootsIn(catalog);
      }
      // Only a selected step skill can be missing: a leading `/name` that is no skill is a
      // backend's own command (`/compact`), not a miss.
      let installed: string[];
      if (inPlace) {
        // In place, the cwd is the user's checkout: its skill dirs are what `discoverSkills` reads
        // first, so a written-out copy would shadow the real skill for good. Keep the pre-provision
        // behavior there — only the selected team skill, refreshed on every run.
        installed = [];
        for (const skill of roots) {
          if (skill.source !== 'team' || !skill.team?.dir) continue;
          if (await materializeSkillDir(state.cwd, skill).catch(() => false)) installed.push(skill.name);
        }
      } else {
        installed = await provisionSkills(state.cwd, roots, catalog);
      }
      return installed;
    } catch {
      return [];
    }
  }

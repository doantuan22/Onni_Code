import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { AutomationStore } from './store.ts';
import type { ScheduleAutomationDefinition } from './types.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const probe = vi.hoisted(() => vi.fn());
vi.mock('../core/codex-usage-probe.ts', () => ({ probeCodexIdentity: probe }));
const { previewDeferredStart, validateDeferredBinding, DeferredBindingError, DeferredPrelaunchError } = await import('./deferred-start.ts');

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'deferred-check-')));
  mkdirSync(join(root, 'codex'));
  vi.stubEnv('ONNI_HOME', join(root, 'home')); vi.stubEnv('CODEX_HOME', join(root, 'codex')); vi.stubEnv('ONNI_DRY_RUN', '');
  probe.mockReset();
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs(); });
const task = { task: 'Later', workflow: 'quick-task', runner: 'codex' } as const;
const start = { kind: 'at', date: '2099-01-01', hour: 9, minute: 0 } as const;
const result = (identity?: string) => ({ identity: identity ?? null });
async function scheduled(identity?: string) {
  probe.mockResolvedValueOnce(result(identity));
  const { binding, schedule, preview } = await previewDeferredStart(root, { task, start }, true);
  expect(preview.available).toBe(true);
  return { deferredStart: { binding: binding! }, task: { prompt: 'Later', workflow: 'quick-task', runner: 'codex' }, schedule } as unknown as Parameters<typeof validateDeferredBinding>[1];
}

it('binds an API-key Codex login (no identity) by profile location instead of refusing', async () => {
  const definition = await scheduled();
  expect(definition.deferredStart!.binding.accounts[0]).not.toHaveProperty('identity');
  await expect(validateDeferredBinding(root, definition)).resolves.toBeUndefined();
});
it('treats an unanswered identity check as transient, and only a different login as invalid', async () => {
  const definition = await scheduled('alice');
  probe.mockResolvedValueOnce({ unavailable: true });
  const transient = await validateDeferredBinding(root, definition).catch(e => e);
  expect(transient).toBeInstanceOf(DeferredPrelaunchError);
  expect(transient).not.toBeInstanceOf(DeferredBindingError);
  probe.mockResolvedValueOnce(result('bob'));
  await expect(validateDeferredBinding(root, definition)).rejects.toBeInstanceOf(DeferredBindingError);
  probe.mockResolvedValueOnce(result('alice'));
  await expect(validateDeferredBinding(root, definition)).resolves.toBeUndefined();
});
it('still refuses a preview when the Codex check gets no answer', async () => {
  probe.mockResolvedValueOnce({ unavailable: true });
  expect((await previewDeferredStart(root, { task, start }, true)).preview).toMatchObject({ available: false, reason: 'account-unverifiable' });
});
it('lets dry runs schedule Codex by date without a login probe', async () => {
  vi.stubEnv('ONNI_DRY_RUN', '1');
  expect((await previewDeferredStart(root, { task, start }, true)).preview.available).toBe(true);
  expect(probe).not.toHaveBeenCalled();
});
it('names a missing profile directory instead of a generic verification failure', async () => {
  vi.stubEnv('CODEX_HOME', join(root, 'missing'));
  expect((await previewDeferredStart(root, { task, start }, true)).preview).toMatchObject({ available: false, message: expect.stringContaining('profile directory is missing') });
});
it('previews use the cached identity read; launch revalidation reads fresh', async () => {
  const definition = await scheduled('alice');
  expect(probe.mock.calls[0]![1]).toEqual({ force: false });
  probe.mockResolvedValueOnce(result('alice'));
  await validateDeferredBinding(root, definition);
  expect(probe.mock.calls[1]![1]).toBeUndefined();
});

it.each([
  ['claude', 'CLAUDE_CONFIG_DIR'],
  ['codex', 'CODEX_HOME'],
  ['opencode', 'XDG_CONFIG_HOME'],
  ['cursor', 'CURSOR_CONFIG_DIR'],
  ['copilot', 'COPILOT_HOME'],
] as const)('keeps the missing-profile gate for %s', async (runner, env) => {
  vi.stubEnv(env, join(root, 'missing-provider-home'));
  expect((await previewDeferredStart(root, { task: { ...task, runner }, start }, true)).preview)
    .toMatchObject({ available: false, reason: 'account-unverifiable' });
  expect(probe).not.toHaveBeenCalled();
});

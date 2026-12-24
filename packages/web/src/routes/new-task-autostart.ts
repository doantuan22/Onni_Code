import type { CreateRunInput, Runner } from '@onni/api-client'

import { translate, type Translate } from '@/lib/i18n'
import { buildCreateRunBody, type TaskSource } from './new-task-form'
import type { NewTaskParams } from './new-task-params'

/**
 * Bookmarklet auto-start (spec 011) — the React half of `handleDeepLink()` in web/app.js,
 * protected by BACKWARD_COMPATIBILITY.md: `/new?skill=&ref=&auto=1&key=` from a saved
 * bookmarklet must behave EXACTLY as it did on the legacy page.
 *
 * Legacy semantics, verified against `web/app.js`:
 *  - no `ref` (nor the `task` alias) → nothing to do beyond a plain composer;
 *  - `auto=1` + the correct launch key → POST /api/runs immediately, unattended;
 *  - `auto=1` + a wrong/missing key (or an unreachable key endpoint) → BLOCKED: prefill
 *    only, the user presses Start;
 *  - no `auto` → prefill + a toast;
 *  - the skill name is NOT validated client-side — the server starts the run and notes
 *    "skill not found … running with the plain prompt" (src/workflows/run.ts). Blocking an
 *    unknown skill here would break saved bookmarklets that legacy honored.
 */

/** The exact unattended-start body. Legacy sent the ref as the literal step prompt with
 *  `task: ref` alongside; Step 1.1's `buildCreateRunBody` sends `prompt: '{{task}}'` with the
 *  same `task` — identical after template substitution, and pinned that way so the bookmarklet
 *  path and the composer submit can never drift apart. The runner stays absent when the
 *  resolved connected runner is the server default; a connected fallback is explicit so the
 *  server cannot resolve the request back to a disconnected default. */
export function bookmarkletRunBody(
  params: NewTaskParams,
  runner: Runner,
  defaultRunner: Runner,
): CreateRunInput {
  const source: TaskSource =
    params.skill !== ''
      ? { source: 'skill', ref: params.skill }
      : { source: 'workflow', ref: 'quick-task' }
  return buildCreateRunBody({
    task: params.ref,
    source,
    model: '',
    runner,
    defaultRunner,
    images: [],
  })
}

/** Why the composer is showing a prefilled form instead of a started run. */
export type DeepLinkNotice =
  | { kind: 'prefill' }
  | { kind: 'blocked' }
  | { kind: 'failed'; message: string }

const english: Translate = (text, vars) => translate('en', text, vars)

/** The one toast the deep-link handling shows (legacy `alertBar` had exactly one line too).
 *  `unknownSkill` is the skill param when it matches nothing installed here — the honest case
 *  legacy papered over by embedding the name in the task text. */
export function deepLinkToast(
  notice: DeepLinkNotice,
  unknownSkill: string,
  t: Translate = english,
): { message: string; tone: 'default' | 'danger' } {
  if (notice.kind === 'failed') {
    return {
      message: t('Automatic launch failed: {message} — review the task and click Start task.', {
        message: notice.message,
      }),
      tone: 'danger',
    }
  }
  if (notice.kind === 'blocked') {
    return {
      message: t('Automatic launch blocked — review the task and click Start task.'),
      tone: 'danger',
    }
  }
  if (unknownSkill !== '') {
    return {
      message: t('Skill “{skill}” was not found — prefilled as a standard task. Review and click Start task.', {
        skill: unknownSkill,
      }),
      tone: 'danger',
    }
  }
  return {
    message: t('Prefilled from link — review the task and click Start task.'),
    tone: 'default',
  }
}

/** Legacy's prefill for a skill the picker cannot select: the intent goes into the task text
 *  verbatim (`initFromQuery` wrote exactly this string) and quick-task resolves it from prose. */
export function unknownSkillPrefillText(skill: string, ref: string): string {
  return `Use the "${skill}" skill on: ${ref}`
}

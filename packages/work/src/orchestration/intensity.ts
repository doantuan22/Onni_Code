/**
 * What a session is told about its work intensity (docs/design/work-intensity-modes.md §7). One
 * line per rule the engine enforces: the gate's refusal teaches the rest. No intensity returns no
 * lines, so a run that never typed an `@` token renders exactly what it did before. Pure.
 */
import type { Intensity } from '@onni/contract';

export type IntensitySeat = 'manager' | 'worker';

export function intensityLines(seat: IntensitySeat, intensity: Intensity | undefined): string[] {
  if (!intensity) return [];
  if (seat === 'manager') {
    return intensity === 'fast'
      ? [
          'Fast mode (@nhanh): spend your effort on the plan, then send every ready part in one turn. Onni refuses an implement order until the saved plan has 2+ parts (or one part that says why it cannot be split).',
          'Give parts that run together separate scopes. A worker question never holds it up and expires in 5 minutes.',
        ]
      : [
          'Deep mode (@chuyensau): workers may raise up to 8 items per order; they reach you batched, blocking ones first. Answer each. onni task answer <id> --extend <minutes> waits longer without answering (twice at most).',
          'Every open plan part needs assumptions and risks. A part with assumptions is investigated (--kind investigate --part <id>) before it is built.',
          'onni task message sends a numbered directive the worker must acknowledge. A large diff you accept on your own reading gets an independent review automatically.',
        ];
  }
  return intensity === 'fast'
    ? ['Fast mode: raise a question only when you cannot proceed; it does not block you and expires in 5 minutes, so decide on your own recommendation and say so in your report.']
    : ['Deep mode: raise questions and objections early (up to 8 per order). A message that starts "Manager directive" must be acknowledged in your final report: received, applied or not, and why.'];
}

/** The long brief appends this as a section; the compact brief carries the same lines in its card. */
export function intensitySection(seat: IntensitySeat, intensity: Intensity | undefined): string {
  const lines = intensityLines(seat, intensity);
  return lines.length ? `## Work mode\n${lines.map((line) => `- ${line}`).join('\n')}` : '';
}

/**
 * The compact brief with event playbooks is ON by default; set `ONNI_COMPACT_BRIEF=0` to
 * opt back into the legacy full briefs (docs/design/orchestration-core.md §5).
 */
export function compactBriefEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ONNI_COMPACT_BRIEF !== '0';
}

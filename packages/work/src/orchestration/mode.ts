/**
 * The compact brief with event playbooks is opt-in until a before/after comparison on real tasks
 * says it is not worse (docs/design/orchestration-core.md §5, wave 2).
 */
export function compactBriefEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ONNI_COMPACT_BRIEF === '1';
}

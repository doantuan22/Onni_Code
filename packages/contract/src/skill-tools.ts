import { z } from 'zod';

/**
 * Skill tools: techniques an agent calls when it needs them, served by the `onni-skills` MCP
 * server. Separate from the workflow servers (`onni-dispatch`, `onni-workspace`): these work for
 * every task, and the user switches each one on or off.
 */
export const SKILL_TOOL_IDS = ['review_changes', 'find_impact', 'trace_history', 'use_skill'] as const;
export const skillToolIdSchema = z.enum(SKILL_TOOL_IDS);
export type SkillToolId = z.infer<typeof skillToolIdSchema>;

export const skillToolsSettingsSchema = z.object({
  enabled: z.boolean(),
  tools: z.object({
    review_changes: z.boolean(),
    find_impact: z.boolean(),
    trace_history: z.boolean(),
    use_skill: z.boolean(),
  }),
});
export type SkillToolsSettings = z.infer<typeof skillToolsSettingsSchema>;

export const DEFAULT_SKILL_TOOLS: SkillToolsSettings = {
  enabled: true,
  tools: { review_changes: true, find_impact: true, trace_history: true, use_skill: true },
};

/** Partial: only the switches named change. */
export const skillToolsPatchSchema = z.object({
  enabled: z.boolean().optional(),
  tools: skillToolsSettingsSchema.shape.tools.partial().optional(),
});
export type SkillToolsPatch = z.infer<typeof skillToolsPatchSchema>;

/** Stored settings over the defaults: a tool the file does not name yet is on. */
export function resolveSkillTools(stored?: { enabled?: boolean; tools?: Partial<Record<string, boolean>> }): SkillToolsSettings {
  const tools = { ...DEFAULT_SKILL_TOOLS.tools };
  for (const id of SKILL_TOOL_IDS) tools[id] = stored?.tools?.[id] ?? tools[id];
  return { enabled: stored?.enabled ?? DEFAULT_SKILL_TOOLS.enabled, tools };
}

export function enabledSkillTools(settings: SkillToolsSettings): SkillToolId[] {
  return settings.enabled ? SKILL_TOOL_IDS.filter((id) => settings.tools[id]) : [];
}

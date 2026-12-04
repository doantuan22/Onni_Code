import {
  BellIcon,
  BrainIcon,
  BookmarkIcon,
  BotIcon,
  FileCogIcon,
  FolderGit2Icon,
  FoldersIcon,
  GaugeIcon,
  UsersIcon,
  IdCardIcon,
  PackageCheckIcon,
  KeyboardIcon,
  ListChecksIcon,
  MessageSquareTextIcon,
  PaletteIcon,
  KeyRoundIcon,
  TicketIcon,
  ShieldIcon,
} from 'lucide-react'
import type { ComponentType, SVGProps } from 'react'

import type { Capabilities } from '@onni/api-client'
import { lazyRoute } from '@/lib/lazy-route'

// Lazy-load every settings section so the main entry bundle never pays for all 21 forms on boot.
const AccountsSection = lazyRoute(() => import('./accounts-section').then((m) => ({ default: m.AccountsSection })))
const AgentConfigSection = lazyRoute(() => import('./agent-config-section').then((m) => ({ default: m.AgentConfigSection })))
const AgentsSection = lazyRoute(() => import('./agents-section').then((m) => ({ default: m.AgentsSection })))
const AppearanceSection = lazyRoute(() => import('./appearance').then((m) => ({ default: m.AppearanceSection })))
const GlobalInstructionsSection = lazyRoute(() => import('./global-instructions-section').then((m) => ({ default: m.GlobalInstructionsSection })))
const InstructionsSection = lazyRoute(() => import('./instructions-section').then((m) => ({ default: m.InstructionsSection })))
const KeyboardSection = lazyRoute(() => import('./keyboard-section').then((m) => ({ default: m.KeyboardSection })))
const BookmarkletsSection = lazyRoute(() => import('./bookmarklets-section').then((m) => ({ default: m.BookmarkletsSection })))
const NotificationsSection = lazyRoute(() => import('./notifications-section').then((m) => ({ default: m.NotificationsSection })))
const ProjectsSection = lazyRoute(() => import('./projects-section').then((m) => ({ default: m.ProjectsSection })))
const AgentPermissionsSection = lazyRoute(() => import('./agent-permissions-section').then((m) => ({ default: m.AgentPermissionsSection })))
const ManagerWorkerSection = lazyRoute(() => import('./manager-worker-section').then((m) => ({ default: m.ManagerWorkerSection })))
const ManagerMemorySection = lazyRoute(() => import('./manager-memory-section').then((m) => ({ default: m.ManagerMemorySection })))
const ResourcesSection = lazyRoute(() => import('./resources-section').then((m) => ({ default: m.ResourcesSection })))
const SkillsSection = lazyRoute(() => import('./skills-section').then((m) => ({ default: m.SkillsSection })))
const TasksSection = lazyRoute(() => import('./tasks-section').then((m) => ({ default: m.TasksSection })))
const WorktreesSection = lazyRoute(() => import('./worktrees-section').then((m) => ({ default: m.WorktreesSection })))
const TrackerSection = lazyRoute(() => import('./tracker-section').then((m) => ({ default: m.TrackerSection })))
const ProjectSecretsSection = lazyRoute(() => import('./secrets-section').then((m) => ({ default: m.ProjectSecretsSection })))
const WorkspaceSecretsSection = lazyRoute(() => import('./secrets-section').then((m) => ({ default: m.WorkspaceSecretsSection })))

/** A host section followed by the sections nested into it (they keep their own URLs too). */
function withNested(...parts: ComponentType[]): ComponentType {
  return function NestedSections() {
    return (
      <div className="flex flex-col gap-10">
        {parts.map((Part, index) => (
          <Part key={index} />
        ))}
      </div>
    )
  }
}
const TasksWithWorktrees = withNested(TasksSection, WorktreesSection)
const TrackerWithBookmarklets = withNested(TrackerSection, BookmarkletsSection)
const AccountsWithPermissions = withNested(AccountsSection, AgentPermissionsSection)

/**
 * The Settings section registry (R6 Step 1.3, spec §"Settings"): the ONE place a section is
 * declared. The shell renders the section nav and the routes from this list, so adding a
 * section later is one entry here — no layout work, no route wiring.
 *
 * Since the multi-project split (step 3.5, spec §"Settings split") every entry also declares
 * its `scope`, and that single field decides everything downstream — which URL the section
 * lives at (`/p/<id>/settings/<id>` vs `/settings/global/<id>`), which nav lists it, and which
 * store it writes. The rule of thumb: does the setting describe THIS REPO (agents, instructions,
 * tasks, worktrees, bookmarklets) or the person/machine (appearance, notifications, host
 * resources, the project registry)?
 *
 * `hidden` sections are declared but not routed and not listed: MCP now lives inside Agent
 * config as a per-agent subsection.
 */

export type SettingsSectionId =
  | 'bookmarklets'
  | 'appearance'
  | 'accounts'
  | 'agents'
  | 'agent-config'
  | 'instructions'
  | 'global-instructions'
  | 'tasks'
  | 'resources'
  | 'manager-worker'
  | 'manager-memory'
  | 'agent-permissions'
  | 'worktrees'
  | 'projects'
  | 'notifications'
  | 'keyboard'
  | 'skills'
  | 'tracker'
  | 'secrets'
  | 'workspace-secrets'

/** Which settings area a section belongs to — and therefore which store it writes. */
export type SettingsScope = 'project' | 'global'

export interface SettingsSection {
  id: SettingsSectionId
  title: string
  /** The one-liner under the title — the shell's desktop header and the index cards share it. */
  description: string
  icon: ComponentType<SVGProps<SVGSVGElement>>
  component: ComponentType
  /** `project` → `/p/<projectId>/settings/<id>`, `global` → `/settings/global/<id>`. */
  scope: SettingsScope
  /** Declared but not yet implemented: no nav entry, no route (the URL is honestly a 404). */
  hidden?: boolean
  /** Still routed (old links keep working) but not listed in the nav: a host section renders it
   *  as a sub-panel instead, so the nav stays short. */
  nested?: boolean
  /** The column the body centres in, so the page header can start where the content starts.
   *  `form` (default) is `max-w-3xl`, `wide` is `max-w-5xl`, `full` is a layout that spans the pane. */
  measure?: 'form' | 'wide' | 'full'
}

export const SETTINGS_SECTIONS: SettingsSection[] = [
  // ---- project scope (`/p/<projectId>/settings/…`) — core repo settings first, integrations after ---
  {
    id: 'agents',
    title: 'Agents',
    description: 'Providers, default runner and models.',
    icon: BotIcon,
    component: AgentsSection,
    scope: 'project',
  },
  {
    id: 'tasks',
    title: 'Tasks',
    description: 'Development model, landing, required checks, base branch, review, live titles — and how many finished worktrees to keep.',
    icon: ListChecksIcon,
    component: TasksWithWorktrees,
    scope: 'project',
  },
  {
    id: 'instructions',
    title: 'Project instructions',
    description: 'What you write for the models: system prompt, branch naming, prompt templates.',
    icon: MessageSquareTextIcon,
    component: InstructionsSection,
    scope: 'project',
  },
  {
    id: 'worktrees',
    title: 'Worktrees',
    description: 'How many finished task worktrees this project keeps on disk.',
    icon: FolderGit2Icon,
    component: WorktreesSection,
    nested: true,
    scope: 'project',
  },
  {
    id: 'agent-config',
    title: 'Agent config',
    description: 'Edit the coding agents’ own config files, per scope.',
    icon: FileCogIcon,
    component: AgentConfigSection,
    scope: 'project',
  },
  {
    id: 'manager-memory',
    title: 'Manager memory',
    description: 'Lessons managers leave for later tasks in this project.',
    icon: BrainIcon,
    component: ManagerMemorySection,
    scope: 'project',
  },
  {
    id: 'tracker',
    title: 'Issue tracker',
    description: 'Connect this project to Jira or Linear, and launch skills from a GitHub PR or issue.',
    icon: TicketIcon,
    component: TrackerWithBookmarklets,
    scope: 'project',
  },
  {
    id: 'secrets',
    title: 'Project secrets',
    description: 'Encrypted values for this project’s check steps and onni — never for agents.',
    icon: KeyRoundIcon,
    component: ProjectSecretsSection,
    scope: 'project',
  },
  {
    id: 'bookmarklets',
    title: 'Bookmarklets',
    description: 'Launch skills from a GitHub PR or issue.',
    icon: BookmarkIcon,
    component: BookmarkletsSection,
    nested: true,
    scope: 'project',
  },
  // ---- global scope (`/settings/global/…`) — the user and the machine, in mockup order -----
  {
    id: 'appearance',
    title: 'Appearance',
    description: 'Theme, accent and density.',
    icon: PaletteIcon,
    component: AppearanceSection,
    scope: 'global',
  },
  {
    id: 'notifications',
    title: 'Notifications',
    description: 'Browser notifications when an agent needs you.',
    icon: BellIcon,
    component: NotificationsSection,
    scope: 'global',
  },
  {
    id: 'keyboard',
    title: 'Keyboard',
    description: 'Shortcuts for task commands.',
    icon: KeyboardIcon,
    component: KeyboardSection,
    scope: 'global',
  },
  {
    id: 'resources',
    title: 'Resources',
    description: 'Parallel tasks and per-task memory limit, across every project.',
    icon: GaugeIcon,
    component: ResourcesSection,
    scope: 'global',
    measure: 'full',
  },
  {
    id: 'manager-worker',
    title: 'Manager–Worker',
    description: 'Presets: one agent manages, chosen agents work.',
    icon: UsersIcon,
    component: ManagerWorkerSection,
    scope: 'global',
  },
  {
    id: 'agent-permissions',
    title: 'Agent permissions',
    description: 'What Antigravity may do without asking.',
    icon: ShieldIcon,
    component: AgentPermissionsSection,
    nested: true,
    scope: 'global',
  },
  {
    id: 'skills',
    title: 'Skills',
    description: 'Organisation skill repositories shared across every project.',
    icon: PackageCheckIcon,
    component: SkillsSection,
    scope: 'global',
  },
  {
    id: 'global-instructions',
    title: 'Global instructions',
    description: 'A system prompt for every task in every project; a project’s own wins where they conflict.',
    icon: MessageSquareTextIcon,
    component: GlobalInstructionsSection,
    scope: 'global',
  },
  {
    id: 'workspace-secrets',
    title: 'Workspace secrets',
    description: 'Encrypted values shared by every project on this machine — never for agents.',
    icon: KeyRoundIcon,
    component: WorkspaceSecretsSection,
    scope: 'global',
  },
  {
    id: 'accounts',
    title: 'Agent accounts',
    description: 'Second logins, the agent and models a project uses when it has chosen none, and what Antigravity may do without asking.',
    icon: IdCardIcon,
    component: AccountsWithPermissions,
    scope: 'global',
    measure: 'wide',
  },
  {
    id: 'projects',
    title: 'Projects',
    description: 'The workspace registry and where GitHub checkouts land.',
    icon: FoldersIcon,
    component: ProjectsSection,
    scope: 'global',
    measure: 'wide',
  },
]

/**
 * What one settings area's nav and route table actually show — hidden sections drop out
 * entirely, and so does everything belonging to the OTHER scope. The two areas are rendered by
 * the same shell, so this filter is the only thing keeping them apart.
 */
export function visibleSettingsSections(
  scope: SettingsScope,
  capabilities?: Partial<Pick<Capabilities, 'singleProject'>>,
  { nav = false }: { nav?: boolean } = {},
): SettingsSection[] {
  return SETTINGS_SECTIONS.filter(
    (section) =>
      !section.hidden &&
      !(nav && section.nested) &&
      section.scope === scope &&
      !(capabilities?.singleProject === true && section.id === 'projects'),
  )
}

/** Both areas at once — what the unified nav (spec 2026-10-13-unified-settings) renders: the
 *  global sections as flat rows, the project sections under every project in the tree. */
export function settingsSectionsByScope(
  capabilities?: Partial<Pick<Capabilities, 'singleProject'>>,
): Record<SettingsScope, SettingsSection[]> {
  return {
    global: visibleSettingsSections('global', capabilities, { nav: true }),
    project: visibleSettingsSections('project', capabilities, { nav: true }),
  }
}

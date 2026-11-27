import { useQueryClient } from '@tanstack/react-query'
import * as React from 'react'

import { putWorkspaceUiState } from '@/api/client'
import { useWorkspaceUiState, workspaceQueryKeys } from '@/api/queries'
import { toast } from '@/components/ui/toaster'
import {
  applyAppearance,
  normalizeAppearance,
  readStoredAppearance,
  writeStoredAppearance,
  type Appearance,
  type Density,
  type ScenePreferences,
  type Width,
} from '@/lib/appearance'
import { SceneProvider } from './scene-provider'

type AppearanceContextValue = {
  density: Density
  width: Width
  scene: ScenePreferences
  setDensity: (density: Density) => void
  setWidth: (width: Width) => void
  setScene: (scene: ScenePreferences) => void
}

type ScenePatch = Partial<Omit<ScenePreferences, 'surfaces' | 'mode'>> & {
  surfaces?: Partial<ScenePreferences['surfaces']>
  mode?: Partial<ScenePreferences['mode']>
}
type AppearancePatch = Partial<Pick<Appearance, 'density' | 'width'>> & { scene?: ScenePatch }

function sceneChanges(previous: ScenePreferences, next: ScenePreferences): ScenePatch {
  const patch: ScenePatch = {}
  for (const key of ['on', 'id', 'visibility', 'speed', 'time', 'timeSource', 'motion'] as const) {
    if (previous[key] !== next[key]) Object.assign(patch, { [key]: next[key] })
  }
  for (const key of ['surfaces', 'mode'] as const) {
    const changes: Record<string, unknown> = {}
    for (const field of Object.keys(previous[key]) as Array<keyof ScenePreferences[typeof key]>) {
      if (previous[key][field] !== next[key][field]) changes[field] = next[key][field]
    }
    if (Object.keys(changes).length > 0) Object.assign(patch, { [key]: changes })
  }
  return patch
}

function applyPatch(appearance: Appearance, patch: AppearancePatch): Appearance {
  const scene = patch.scene
    ? {
        ...appearance.scene,
        ...patch.scene,
        surfaces: { ...appearance.scene.surfaces, ...patch.scene.surfaces },
        mode: { ...appearance.scene.mode, ...patch.scene.mode },
      }
    : appearance.scene
  return normalizeAppearance({ ...appearance, ...patch, scene })
}

function mergePatches(previous: AppearancePatch, next: AppearancePatch): AppearancePatch {
  return {
    ...previous,
    ...next,
    ...(previous.scene || next.scene
      ? {
          scene: {
            ...previous.scene,
            ...next.scene,
            surfaces: { ...previous.scene?.surfaces, ...next.scene?.surfaces },
            mode: { ...previous.scene?.mode, ...next.scene?.mode },
          },
        }
      : {}),
  }
}

const AppearanceContext = React.createContext<AppearanceContextValue | null>(null)

/** Owns the density + width preferences (Settings → Appearance, R6 Step 1.3).
 *
 *  Boot order, mirroring the theme's no-flash contract:
 *   1. the pre-paint script in index.html stamped historical appearance data from the
 *      localStorage mirror before the bundle loaded;
 *   2. this provider seeds from the same mirror, so mounting never repaints;
 *   3. when `GET /api/workspace/ui-state` answers, the server value is authoritative — it is
 *      applied and mirrored, so the next cold load pre-paints the truth.
 *
 *  The store is the GLOBAL one (`~/.onni/ui-state.json`) since the multi-project split
 *  (step 3.5, spec §"Settings split"): density and reading width describe the person at the keyboard,
 *  not a repo, and this provider sits ABOVE the router — it has no project scope to write to
 *  in the first place. Migration 001 copied the pre-existing per-repo value up, so upgrading
 *  keeps whatever the boot project had; the per-repo key is left alone and simply ignored.
 *
 *  Writes go through `PUT /api/workspace/ui-state` with the FULL `appearance` object every
 *  time: the server merges ui-state shallowly (top-level keys), so a partial preference
 *  would drop the other stored values. On a failed write the server truth is re-fetched and
 *  re-applied — the control must not claim a persistence the file never got.
 */
export function AppearanceProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient()
  const uiState = useWorkspaceUiState()
  const [appearance, setAppearanceState] = React.useState<Appearance>(readStoredAppearance)
  const appearanceRef = React.useRef(appearance)
  const hydratedRef = React.useRef(false)
  const pendingPatchRef = React.useRef<AppearancePatch>({})
  const writeQueueRef = React.useRef(Promise.resolve())

  const enqueueWrite = React.useCallback((next: Appearance) => {
    const request = writeQueueRef.current.then(() => putWorkspaceUiState({ appearance: next }))
    writeQueueRef.current = request.then(() => {}, () => {})
    void request.then((merged) => {
      queryClient.setQueryData(workspaceQueryKeys.uiState, merged)
    }).catch((error: unknown) => {
      toast(error instanceof Error ? error.message : String(error), { tone: 'danger' })
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.uiState })
    })
  }, [queryClient])

  // The server's word wins over the mirror — including "no appearance key" meaning defaults,
  // so wiping ui-state.json honestly resets every browser that visits.
  const serverAppearance = uiState.data
  React.useEffect(() => {
    if (serverAppearance === undefined || hydratedRef.current) return
    hydratedRef.current = true
    const pendingPatch = pendingPatchRef.current
    pendingPatchRef.current = {}
    const next = applyPatch(normalizeAppearance(serverAppearance.appearance), pendingPatch)
    appearanceRef.current = next
    setAppearanceState(next)
    writeStoredAppearance(next)
    if (Object.keys(pendingPatch).length > 0) enqueueWrite(next)
  }, [serverAppearance, enqueueWrite])

  // Layout effect, not effect: the attributes must land before the browser paints the tree.
  React.useLayoutEffect(() => {
    applyAppearance(document.documentElement, appearance)
  }, [appearance])

  const save = React.useCallback(
    (patch: AppearancePatch) => {
      const effectivePatch = patch.scene
        ? { ...patch, scene: sceneChanges(appearanceRef.current.scene, patch.scene as ScenePreferences) }
        : patch
      const next = applyPatch(appearanceRef.current, effectivePatch)
      appearanceRef.current = next
      setAppearanceState(next)
      writeStoredAppearance(next)
      if (hydratedRef.current) enqueueWrite(next)
      else pendingPatchRef.current = mergePatches(pendingPatchRef.current, effectivePatch)
    },
    [enqueueWrite],
  )

  const setDensity = React.useCallback(
    (density: Density) => save({ density }),
    [save],
  )
  const setWidth = React.useCallback(
    (width: Width) => save({ width }),
    [save],
  )

  const setScene = React.useCallback(
    (scene: ScenePreferences) => save({ scene }),
    [save],
  )

  const value = React.useMemo<AppearanceContextValue>(
    () => ({
      density: appearance.density,
      width: appearance.width,
      scene: appearance.scene,
      setDensity,
      setWidth,
      setScene,
    }),
    [appearance, setDensity, setWidth, setScene],
  )

  return (
    <AppearanceContext.Provider value={value}>
      <SceneProvider scene={appearance.scene} onChange={setScene}>
        {children}
      </SceneProvider>
    </AppearanceContext.Provider>
  )
}

export function useAppearance(): AppearanceContextValue {
  const context = React.useContext(AppearanceContext)
  if (!context) throw new Error('onni: useAppearance() must be called inside <AppearanceProvider>')
  return context
}

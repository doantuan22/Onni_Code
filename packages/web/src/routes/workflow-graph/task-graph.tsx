import type { ApiRun } from '@onni/api-client'

import { ActivityGraph } from './activity-graph'
import { RunHeader } from '../task-thread/run-header'

/**
 * The task view's live activity graph (spec 2026-09-30-workflow-node-editor, phase 3): who is
 * working on what, live, with each node's state and the links between them. Live for free: it
 * reads the run record, which the global SSE stream already patches in place.
 */
export function TaskGraphView({ run, embedded = false }: { run: ApiRun; embedded?: boolean }) {
  return (
    <div data-route="task-graph" className="flex h-full min-h-0 flex-col">
      {embedded ? null : <RunHeader run={run} tab="graph" />}
      <ActivityGraph run={run} />
    </div>
  )
}

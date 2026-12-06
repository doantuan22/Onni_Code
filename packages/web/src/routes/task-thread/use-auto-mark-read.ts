import { useEffect, useRef } from 'react'
import { useMarkRunSeen } from '@/api/queries'
import { canBeUnread, isUnread, type ReadStateInput } from '@/lib/read-state'

type AutoReadRun = ReadStateInput & { id: string }

/**
 * The read receipt for a task the user opens: `POST /runs/:id/read` once per finished run.
 *
 * Two guards keep it from looping. `isUnread` also answers true for a LIVE run whose
 * `lastViewedSeq` trails `lastSeq`, a state `/read` never clears (`/viewed` owns it); and the
 * mutation's optimistic `seenAt` changes the effect's own dependency. Together they re-posted
 * every ~10 ms, and each post cancels the in-flight runs-list and run refetches, starving the
 * sidebar and the graph while the chat stream kept going. So: finished runs only, and one receipt
 * per (task visit, finish, archive state).
 *
 * `suppressedRun` holds the run the user just marked unread, so the effect does not undo it.
 */
export function useAutoMarkRead(
  run: AutoReadRun | undefined,
  routeId: string | undefined,
  suppressedRun: { current: string | undefined },
): void {
  const { mutate: markRunSeen } = useMarkRunSeen()
  const sent = useRef<string | undefined>(undefined)

  // A new visit (including /tasks/A → /tasks/B → /tasks/A) may send its receipt again.
  useEffect(() => {
    sent.current = undefined
  }, [routeId])

  useEffect(() => {
    if (!run) return
    if (suppressedRun.current === run.id) return
    if (!canBeUnread(run) || !isUnread(run)) return
    const key = `${run.id}|${run.finishedAt ?? ''}|${run.archived ? 1 : 0}`
    if (sent.current === key) return
    sent.current = key
    markRunSeen(run.id)
  }, [
    markRunSeen,
    suppressedRun,
    run?.id,
    run?.status,
    run?.finishedAt,
    run?.seenAt,
    run?.archived,
    routeId,
  ])
}

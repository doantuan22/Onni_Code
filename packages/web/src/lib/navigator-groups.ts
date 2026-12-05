import type { RunRecord } from '@onni/api-client'
import { isNavigatorNeedsYou } from './attention'
import type { QuickListBucket, QuickListRow } from './task-groups'

export type NavigatorBucketLabel = 'Pinned' | 'Needs you' | 'Running' | 'Recent' | 'Archived'
export type NavigatorBucket = Omit<QuickListBucket, 'label'> & { label: NavigatorBucketLabel }

const ORDER: readonly NavigatorBucketLabel[] = ['Pinned', 'Needs you', 'Running', 'Recent', 'Archived']

function needsYou(row: QuickListRow): boolean {
  return isNavigatorNeedsYou(row.run)
}

/**
 * Drop dispatched workers from the sidebar's rows: they are browsed in the task's graph. One stays
 * only when it needs you, is the open task, or leads to such a descendant. Decided over the WHOLE
 * run list, never one bucket — a finished worker and its running manager sit in different buckets.
 * Each kept row carries its subtask count, since the rows that would have said it are gone.
 */
export function hideWorkerRows(
  buckets: readonly QuickListBucket[],
  runs: readonly RunRecord[],
  currentRunId: string | null,
): QuickListBucket[] {
  const byId = new Map(runs.map((run) => [run.id, run]))
  const parentOf = (run: RunRecord): RunRecord | undefined => {
    const parentId = run.dispatch?.parentRunId
    return parentId === undefined || parentId === run.id ? undefined : byId.get(parentId)
  }
  const subtasks = new Map<string, number>()
  const listed = new Set<string>()
  for (const run of runs) {
    const parent = parentOf(run)
    // A worker whose manager is gone from the list has no graph to be found in from here.
    if (!parent) listed.add(run.id)
    else subtasks.set(parent.id, (subtasks.get(parent.id) ?? 0) + 1)
    if (run.id !== currentRunId && !isNavigatorNeedsYou(run)) continue
    const seen = new Set<string>()
    for (let at: RunRecord | undefined = run; at && !seen.has(at.id); at = parentOf(at)) {
      seen.add(at.id)
      listed.add(at.id)
    }
  }
  return buckets.flatMap((bucket) => {
    const rows = bucket.rows
      .filter((row) => listed.has(row.run.id))
      .map((row) => ({ ...row, subtasks: subtasks.get(row.run.id) ?? 0 }))
    return rows.length ? [{ label: bucket.label, rows }] : []
  })
}

/** Apply Navigator's attention groups while retaining the task list's filtering and row ordering. */
export function groupNavigatorRows(buckets: readonly QuickListBucket[]): NavigatorBucket[] {
  const rows = new Map<NavigatorBucketLabel, QuickListRow[]>()
  const rowByRunId = new Map<string, QuickListRow>()
  for (const bucket of buckets) {
    for (const row of bucket.rows) {
      rowByRunId.set(row.run.id, row)
    }
  }
  const push = (label: NavigatorBucketLabel, row: QuickListRow) => {
    const list = rows.get(label)
    if (list) list.push(row)
    else rows.set(label, [row])
  }

  for (const bucket of buckets) {
    for (const row of bucket.rows) {
      const label: NavigatorBucketLabel = bucket.label === 'Working'
        ? 'Running'
        : bucket.label === 'Recent' && needsYou(row)
          ? 'Needs you'
          : bucket.label
      push(label, row)
    }
  }

  // A failed worker must stay under its manager (§12.1). Pull the manager chain into Needs you
  // with the worker, removing those managers from their former buckets to avoid duplicate rows.
  const needsYouRows = rows.get('Needs you') ?? []
  const promoted = new Set<string>()
  for (const row of needsYouRows) {
    let parentId = row.run.dispatch?.parentRunId
    const seen = new Set([row.run.id])
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId)
      const parent = rowByRunId.get(parentId)
      if (!parent) break
      if (!promoted.has(parentId)) {
        promoted.add(parentId)
        needsYouRows.unshift(parent)
      }
      parentId = parent.run.dispatch?.parentRunId
    }
  }
  if (promoted.size) {
    for (const [label, bucketRows] of rows) {
      if (label === 'Needs you') continue
      rows.set(label, bucketRows.filter((row) => !promoted.has(row.run.id)))
    }
  }

  return ORDER.flatMap((label) => {
    const bucketRows = rows.get(label)
    return bucketRows?.length ? [{ label, rows: [...new Set(bucketRows)] }] : []
  })
}

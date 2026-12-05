/**
 * Where the Activity graph's wires run. Pure geometry over the grid `activity-graph.ts` lays out, so
 * "no wire crosses a card" is a test rather than a look.
 *
 * The rules:
 *  1. Workers sit on one column grid; the gaps between columns and rows are the only wire space.
 *  2. Assignment: out of the parent's bottom, along one bus under it, down ONE trunk in the gutter
 *     left of the worker's column, then a short stub into the card's left side. Wires to the same
 *     column share the trunk exactly, so they read as one line instead of a bundle.
 *  3. Only the stub belongs to a single worker, so only the stub carries its colour and arrow.
 *  4. A deeper generation takes its own trunk lane, closer to the card.
 *  5. An ordering (`after`) wire uses the other sides — out of the right, into the top — and its own
 *     lanes in those gaps, so it never lies on an assignment.
 */

export type Point = [number, number]

/** Distance of the parent's bus below its card. */
export const BUS_DROP = 30
/** Distance of a column trunk left of its cards, by generation. */
const TRUNK_OFFSETS = [20, 12, 6] as const
/** Distance of an ordering wire right of the card it leaves. */
export const AFTER_EXIT = 16
/** Height of the ordering channel above the card it enters. */
export const AFTER_RISE = 16

export function trunkOffset(depth: number): number {
  return TRUNK_OFFSETS[Math.min(Math.max(depth, 1), TRUNK_OFFSETS.length) - 1]!
}

/** From the parent's bottom port `(sx, sy)` to the worker's left port `(tx, ty)`. */
export function assignRoute(sx: number, sy: number, tx: number, ty: number, depth = 1): { trunk: Point[]; stub: Point[] } {
  const trunkX = tx - trunkOffset(depth)
  const busY = sy + BUS_DROP
  return {
    trunk: [[sx, sy], [sx, busY], [trunkX, busY], [trunkX, ty]],
    stub: [[trunkX, ty], [tx, ty]],
  }
}

/** From the earlier task's right port `(sx, sy)` to the waiting task's top port `(tx, ty)`. */
export function afterRoute(sx: number, sy: number, tx: number, ty: number): Point[] {
  const exitX = sx + AFTER_EXIT
  const channelY = ty - AFTER_RISE
  return [[sx, sy], [exitX, sy], [exitX, channelY], [tx, channelY], [tx, ty]]
}

/** An orthogonal path through `points` with rounded corners of at most `radius`. */
export function roundedPath(points: readonly Point[], radius = 8): string {
  const distinct = points.filter((point, index) => {
    const previous = points[index - 1]
    return !previous || point[0] !== previous[0] || point[1] !== previous[1]
  })
  // A point in the middle of a straight run is not a corner.
  const clean = distinct.filter((point, index) => {
    const previous = distinct[index - 1]
    const next = distinct[index + 1]
    if (!previous || !next) return true
    return !((previous[0] === point[0] && point[0] === next[0]) || (previous[1] === point[1] && point[1] === next[1]))
  })
  const first = clean[0]
  if (!first) return ''
  let d = `M ${first[0]},${first[1]}`
  for (let i = 1; i < clean.length - 1; i++) {
    const [px, py] = clean[i - 1]!
    const [cx, cy] = clean[i]!
    const [nx, ny] = clean[i + 1]!
    const inLength = Math.hypot(cx - px, cy - py)
    const outLength = Math.hypot(nx - cx, ny - cy)
    const r = Math.min(radius, inLength / 2, outLength / 2)
    const ax = cx + ((px - cx) / inLength) * r
    const ay = cy + ((py - cy) / inLength) * r
    const bx = cx + ((nx - cx) / outLength) * r
    const by = cy + ((ny - cy) / outLength) * r
    d += ` L ${ax},${ay} Q ${cx},${cy} ${bx},${by}`
  }
  const last = clean[clean.length - 1]!
  return clean.length > 1 ? `${d} L ${last[0]},${last[1]}` : d
}

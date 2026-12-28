import type { RoadNode, RoadSegment } from '@/types/road-network'
import type { Crosswalk } from '@/types/traffic-rule'
import { outward } from './laneMovements'

const compass: Crosswalk['position'][] = ['EAST', 'SOUTH', 'WEST', 'NORTH']

/** 旧格式按方位存储。没有路臂或多臂同向时不猜测目标。 */
export function crosswalkArms(node: RoadNode, segments: Map<string, RoadSegment>) {
  const arms = new Map<Crosswalk['position'], RoadSegment | null>()
  for (const id of node.connectedSegmentIds) {
    const seg = segments.get(id)
    if (!seg || seg.centerLine.length < 2) continue
    const pos = compass[(Math.round(outward(seg, node.id) * 2 / Math.PI) + 4) % 4]
    arms.set(pos, arms.has(pos) ? null : seg)
  }
  return arms
}

/** 短路两端各预留半段，给停止线和箭头留出净距。 */
export function crosswalkDepth(length: number) {
  return Math.min(3, length / 4)
}

/** 从切口向上游量取漆线近、远边。超短段放不下标线时只守切口。 */
export function stopEdges(length: number, crossing: boolean) {
  const inset = crossing ? crosswalkDepth(length) : 0
  if (length / 2 - inset >= 1) return {near:inset+.5, far:inset+.9}
}

/** 从停止线远边往上游量取。短进口在道路切口处截断。 */
export const APPROACH_SOLID_LENGTH = 30

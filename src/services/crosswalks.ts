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

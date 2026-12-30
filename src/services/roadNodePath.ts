import type { RoadNetwork } from '@/types/road-network'
import { distance, polylineLength } from './polylineGeometry'

/** 编辑按无向道路拓扑找最短中心线。固定搜索方向，反选等长环路时仍经过同一侧。 */
export function roadNodePath(road: Pick<RoadNetwork,'nodes'|'segments'>, from: string, to: string): string[] {
  const reverse = from > to
  const [start, end] = reverse ? [to, from] : [from, to]
  const goal = road.nodes.get(end)
  if (!goal || !road.nodes.has(start)) return []

  // A* 以剩余直线距离为下界，实际代价包括所有弯道采样。
  const costs = new Map([[start, 0]])
  const previous = new Map<string,string>()
  const open = new Map([[start, 0]])
  while (open.size) {
    let current = '', best = Infinity
    for (const [id, estimate] of open) {
      if (estimate < best || (estimate === best && id < current)) {
        current = id
        best = estimate
      }
    }
    open.delete(current)
    if (current === end) {
      const path = [end]
      while (current !== start) {
        current = previous.get(current)!
        path.push(current)
      }
      return reverse ? path : path.reverse()
    }
    for (const id of road.nodes.get(current)!.connectedSegmentIds) {
      const s = road.segments.get(id)
      if (!s || (s.startNodeId !== current && s.endNodeId !== current)) continue
      const next = s.startNodeId === current ? s.endNodeId : s.startNodeId
      const node = road.nodes.get(next)
      if (!node) continue
      const cost = costs.get(current)! + polylineLength(s.centerLine)
      if (!(cost < (costs.get(next) ?? Infinity))) continue
      costs.set(next, cost)
      previous.set(next, current)
      open.set(next, cost + distance(node.position, goal.position))
    }
  }
  return []
}

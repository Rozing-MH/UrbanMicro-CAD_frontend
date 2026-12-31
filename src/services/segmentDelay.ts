import type { LaneMetricSnapshot } from '@/types/simulation'
import type { TopologyData } from '@/types/road-network'
import type { RuleData } from '@/types/traffic-rule'

type Sample = Pick<LaneMetricSnapshot, 'vehicleSeconds' | 'avgSpeed'>

/** 与 Worker 的信控口资格一致。冻结本次仿真输入，暂停后编辑不重算上一窗。 */
export function delayReference({ topology, rules }: { topology: TopologyData; rules: RuleData }) {
  const signals = new Set(rules.ruleSets.filter(s => s.trafficLight).map(s => s.nodeId))
  if (topology.nodes.some(n => signals.has(n.id) && n.connectedSegmentIds.length >= 2)) return null
  return {
    lengths: new Map(topology.segments.map(s => [s.id, s.length])),
    segments: new Map(topology.lanes.map(l => [l.id, l.segmentId])),
    limits: new Map(rules.ruleSets.flatMap(s => s.laneRestrictions.map(r => [r.laneId, r.restriction.speedLimit] as const))),
  }
}

/** 用本窗行驶距离和车秒外推全段，基准为各车道按自身限速行驶同样距离的用时。仅供视图参考。 */
export function estimateSegmentDelay(length: number, samples: { row: Sample; limitKmh: number }[]) {
  let seconds = 0, distance = 0, lost = 0
  for (const { row: { vehicleSeconds, avgSpeed }, limitKmh } of samples) {
    if (avgSpeed === null || vehicleSeconds <= 0 || limitKmh <= 0) continue
    const meters = avgSpeed * vehicleSeconds
    seconds += vehicleSeconds
    distance += meters
    lost += Math.max(0, vehicleSeconds - meters * 3.6 / limitKmh)
  }
  if (!seconds || length <= 0) return null
  return distance ? lost * length / distance : Infinity
}

export function delayText(delay: number | null) {
  if (delay === null) return '—'
  if (delay === Infinity) return '停驶'
  return delay >= 1000 ? '≥1000' : delay.toFixed(1)
}

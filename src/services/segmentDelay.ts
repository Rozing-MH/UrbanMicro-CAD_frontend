import type { LaneMetricSnapshot } from '@/types/simulation'
import type { TopologyData } from '@/types/road-network'
import type { RuleData } from '@/types/traffic-rule'
import type { LOSGrade, SegmentMetric } from '@/types/evaluation'

type Sample = Pick<LaneMetricSnapshot, 'vehicleSeconds' | 'freeFlowSeconds' | 'avgSpeed'>
export type LaneEstimate = { laneNumber: number; seconds: number; speedRatio: number; delay: number; grade: LOSGrade }
export type MapMetric = SegmentMetric & { estimate?: LaneEstimate }

/** 与 Worker 的信控口资格一致。冻结本次仿真输入，暂停后编辑不重算上一窗。 */
export function delayReference({ topology, rules }: { topology: TopologyData; rules: RuleData }) {
  const signals = new Set(rules.ruleSets.filter(s => s.trafficLight).map(s => s.nodeId))
  return {
    hasSignals: topology.nodes.some(n => signals.has(n.id) && n.connectedSegmentIds.length >= 2),
    lengths: new Map(topology.segments.map(s => [s.id, s.length])),
    lanes: new Map(topology.lanes.map(l => [l.id, { segment: l.segmentId, number: l.index + 1 }])),
  }
}

/** 仅借用城市道路速度比分界作短窗参考。信号控制延误仍走 delayToLOS。 */
export function speedRatioGrade(ratio: number): LOSGrade {
  return ratio > .8 ? 'A' : ratio > .67 ? 'B' : ratio > .5 ? 'C' : ratio > .4 ? 'D' : ratio > .3 ? 'E' : 'F'
}

export function estimateLane(length: number, laneNumber: number, row: Sample): LaneEstimate | undefined {
  const { vehicleSeconds: seconds, freeFlowSeconds, avgSpeed } = row
  if (seconds <= 0 || length <= 0 || avgSpeed === null || freeFlowSeconds === undefined) return
  // 参考车秒 / 实际车秒等于按车秒加权的速度比。消除子步累加在分界点的浮点误差。
  const speedRatio = Math.round(Math.min(1, freeFlowSeconds / seconds) * 1e9) / 1e9
  const delay = avgSpeed > 0 ? (1 - speedRatio) * length / avgSpeed : Infinity
  return { laneNumber, seconds, speedRatio, delay, grade: speedRatioGrade(speedRatio) }
}

/** 有至少 1 车秒的车道中取速度比最低者。全部不足时只取车秒最多的车道。 */
export function slowerLane(previous: LaneEstimate | undefined, next: LaneEstimate) {
  if (!previous) return next
  const exposure = Math.min(1, next.seconds + 1e-9) - Math.min(1, previous.seconds + 1e-9)
  if (exposure !== 0) return exposure > 0 ? next : previous
  return next.speedRatio < previous.speedRatio ? next : previous
}

export function delayText(delay: number | null) {
  if (delay === null) return '—'
  if (delay === Infinity) return '停驶'
  return delay >= 1000 ? '≥1000' : delay.toFixed(1)
}

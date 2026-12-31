import type { Lane, RoadNode, RoadSegment } from '@/types/road-network'
import type { SignalStep } from '@/types/traffic-rule'
import { laneEnds, outward, type Junction } from './laneMovements'
import { laneLayout } from '@/utils/roadProfiles'

export function allowsMovement(step: SignalStep, left: boolean) {
  return !step.movement || step.movement === 'ALL' || step.movement === (left ? 'LEFT' : 'THROUGH')
}

export const timings = [
  { key: 'minGreenTime', label: '最小绿灯', min: 5, max: 120, step: 1 },
  { key: 'maxGreenTime', label: '最大绿灯', min: 5, max: 180, step: 1 },
  { key: 'yellowTime', label: '黄灯', min: 1, max: 10, step: 0.5 },
  { key: 'allRedTime', label: '全红', min: 0, max: 5, step: 0.5 },
] as const

export function timingError(step: SignalStep, editing?: typeof timings[number]['key']) {
  let validGreens = true
  for (const field of timings) {
    const value = step[field.key]
    if (!Number.isFinite(value) || value < field.min || value > field.max || value % field.step !== 0) {
      // 允许逐项修复旧工程，其他字段的历史错误不阻塞当前字段。
      if (editing && editing !== field.key) {
        if (field.key === 'minGreenTime' || field.key === 'maxGreenTime') validGreens = false
        continue
      }
      return `${field.label}应为 ${field.min}–${field.max} 秒，间隔 ${field.step} 秒`
    }
  }
  if (editing === 'yellowTime' || editing === 'allRedTime') return ''
  return validGreens && step.minGreenTime > step.maxGreenTime ? '最小绿灯不能超过最大绿灯' : ''
}

// 使用路口端切向。仅在同一方位有多个分支时追加编号，进口和出口共用同一套名称。
export function signalSides(node: RoadNode, segments: Map<string, RoadSegment>) {
  const compass = ['东', '东南', '南', '西南', '西', '西北', '北', '东北']
  const groups = new Map<string,string[]>()
  for (const id of node.connectedSegmentIds) {
    const segment = segments.get(id)
    if (!segment) continue
    const angle = outward(segment,node.id)
    const side = compass[(Math.round(angle * 4 / Math.PI) + 8) % 8]+'侧'
    groups.set(side,[...(groups.get(side) ?? []),id])
  }
  const names = new Map<string,string>()
  for (const [side,ids] of groups) {
    ids.forEach((id,i)=>names.set(id,ids.length===1 ? side : side+(i+1)))
  }
  return names
}

export function signalLanes(node: RoadNode, segments: Map<string, RoadSegment>, lanes: Iterable<Lane>) {
  const result = new Map<string, string>()
  const sides = signalSides(node,segments)
  for (const lane of lanes) {
    const segment = segments.get(lane.segmentId)
    if (!segment || !laneEnds(lane, segment, true).includes(node.id)) continue
    const side = sides.get(segment.id)
    if (side) result.set(lane.id, `${side}进 · ${lane.index+1} 道`)
  }
  return result
}

// 将车道端点沿路口边缘排序。两条连接的端点交替出现时，两股车流必然相交。
export function movementConflict(nodeId: string, segments: Map<string, RoadSegment>, junction: Junction) {
  const lanes = new Map(junction.outgoing)
  for (const { lane } of junction.incoming.values()) lanes.set(lane.id, lane)
  const ports = [...lanes.values()].map(lane => {
    const segment = segments.get(lane.segmentId)!
    const offset = laneLayout(segment.profile).centers[lane.index]
    return { id: lane.id, angle: outward(segment, nodeId), segment: segment.id,
      offset: segment.startNodeId === nodeId ? offset : -offset }
  }).sort((a,b) => a.angle - b.angle || a.segment.localeCompare(b.segment) || a.offset - b.offset)
  const rank = new Map(ports.map((p,i) => [p.id, i]))
  return (a: string, x: string, b: string, y: string) => {
    if (x === y) return `汇入同一出口 ${x}`
    if (x === b || y === a) return '共用双向车道'
    const left = Math.min(rank.get(a)!, rank.get(x)!)
    const right = Math.max(rank.get(a)!, rank.get(x)!)
    const inside = (id: string) => left < rank.get(id)! && rank.get(id)! < right
    if (inside(b) !== inside(y)) return '交叉放行'
  }
}

export function signalConflicts(nodeId: string, segments: Map<string, RoadSegment>, junction: Junction) {
  const conflict = movementConflict(nodeId,segments,junction)
  function exits(id: string, step?: SignalStep) {
    const row = junction.incoming.get(id)
    if (!step || !step.movement || step.movement === 'ALL') return row?.exits ?? []
    return row?.movements.filter(m => !m.banned && !m.excluded &&
      allowsMovement(step,m.direction === 'LEFT' || m.direction === 'U_TURN')).map(m => m.link.toLaneId) ?? []
  }
  return (a: string, b: string, step?: SignalStep) => {
    for (const x of exits(a,step)) {
      for (const y of exits(b,step)) {
        const reason = conflict(a,x,b,y)
        if (reason) return reason
      }
    }
  }
}

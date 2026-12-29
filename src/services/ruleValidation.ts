import { buildLaneMovements, turnAt, turnBan, turnLabel } from './laneMovements'
import { allowsMovement, signalConflicts, signalLanes, timingError } from './signalPlan'
import type { RoadNode, RoadSegment, Lane, LaneArrow } from '@/types/road-network'
import type {
  TrafficLightController,
  LaneRestriction,
  LaneConnector,
  TurnRestriction,
  Crosswalk,
} from '@/types/traffic-rule'
import type { ValidationCheckId, ValidationIssue, ValidationResult, ValidationRuleType } from '@/types/validation'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'

// ============================================================
// Validation Context
// ============================================================

export interface ValidationContext {
  nodes: Map<string, RoadNode>
  segments: Map<string, RoadSegment>
  lanes: Map<string, Lane>
  laneArrows: Map<string, LaneArrow>
  laneConnectors: Map<string, LaneConnector>
  laneRestrictions: Map<string, LaneRestriction>
  turnRestrictions: Map<string, TurnRestriction>
  trafficLights: Map<string, TrafficLightController>
  crosswalks: Map<string, Crosswalk>
}

export function createValidationContext(): ValidationContext {
  const road = useRoadNetworkStore()
  const rules = useTrafficRuleStore()
  return {
    nodes: road.nodes,
    segments: road.segments,
    lanes: road.lanes,
    laneArrows: road.laneArrows,
    laneConnectors: rules.laneConnectors,
    laneRestrictions: rules.laneRestrictions,
    turnRestrictions: rules.turnRestrictions,
    trafficLights: rules.trafficLights,
    crosswalks: rules.crosswalks,
  }
}

// ============================================================
// Topology Helpers
// ============================================================

function sharedNodeId(segA: RoadSegment, segB: RoadSegment): string | null {
  if (segA.startNodeId === segB.startNodeId || segA.startNodeId === segB.endNodeId) return segA.startNodeId
  if (segA.endNodeId === segB.startNodeId || segA.endNodeId === segB.endNodeId) return segA.endNodeId
  return null
}

// ============================================================
// Issue Emitter
// ============================================================

function emit(
  issues: ValidationIssue[],
  ruleType: ValidationRuleType,
  checkId: ValidationCheckId,
  severity: 'error' | 'warning',
  entityId: string,
  message: string,
  nodeId?: string,
): void {
  issues.push({ ruleType, checkId, severity, entityId, message, nodeId })
}

// ============================================================
// 1. Dangling References
// ============================================================

function checkDanglingReferences(ctx: ValidationContext, issues: ValidationIssue[]): void {
  const laneIds = new Set(ctx.lanes.keys())
  const nodeIds = new Set(ctx.nodes.keys())
  const segmentIds = new Set(ctx.segments.keys())

  for (const c of ctx.laneConnectors.values()) {
    if (!laneIds.has(c.fromLaneId)) {
      emit(issues, 'LANE_CONNECTOR', 'DANGLING_LANE_REF', 'error', c.id,
        `车道连接器 ${c.id} 的起始车道 ${c.fromLaneId} 不存在`)
    }
    if (!laneIds.has(c.toLaneId)) {
      emit(issues, 'LANE_CONNECTOR', 'DANGLING_LANE_REF', 'error', c.id,
        `车道连接器 ${c.id} 的目标车道 ${c.toLaneId} 不存在`)
    }
  }

  for (const r of ctx.laneRestrictions.values()) {
    if (!laneIds.has(r.laneId)) {
      emit(issues, 'LANE_RESTRICTION', 'DANGLING_LANE_REF', 'error', r.laneId,
        `车道限制引用的车道 ${r.laneId} 不存在`)
    }
  }

  for (const a of ctx.laneArrows.values()) {
    if (!laneIds.has(a.laneId)) {
      emit(issues, 'LANE_ARROW', 'DANGLING_LANE_REF', 'error', `${a.nodeId}:${a.laneId}`,
        `车道箭头引用的车道 ${a.laneId} 不存在`)
    }
  }

  for (const light of ctx.trafficLights.values()) {
    if (!nodeIds.has(light.nodeId)) {
      emit(issues, 'TRAFFIC_LIGHT', 'DANGLING_NODE_REF', 'error', light.id,
        `信号灯控制器 ${light.id} 引用的节点 ${light.nodeId} 不存在`)
      continue
    }
    for (const step of light.steps) {
      for (const gl of step.greenLanes) {
        if (!laneIds.has(gl)) {
          emit(issues, 'TRAFFIC_LIGHT', 'DANGLING_LANE_REF', 'error', step.id,
            `步阶 ${step.id} 的绿灯车道 ${gl} 不存在`, light.nodeId)
        }
      }
    }
    for (const sensor of light.sensors) {
      if (!laneIds.has(sensor.laneId)) {
        emit(issues, 'SENSOR', 'DANGLING_LANE_REF', 'error', sensor.id,
          `虚拟传感器 ${sensor.id} 引用的车道 ${sensor.laneId} 不存在`, light.nodeId)
      }
    }
  }

  for (const tr of ctx.turnRestrictions.values()) {
    if (!nodeIds.has(tr.nodeId)) {
      emit(issues, 'TURN_RESTRICTION', 'DANGLING_NODE_REF', 'error',
        `${tr.nodeId}:${tr.fromSegmentId}:${tr.toSegmentId}:${tr.restriction}`,
        `转向限制引用的节点 ${tr.nodeId} 不存在`)
    }
    if (!segmentIds.has(tr.fromSegmentId)) {
      emit(issues, 'TURN_RESTRICTION', 'DANGLING_SEGMENT_REF', 'error',
        `${tr.nodeId}:${tr.fromSegmentId}:${tr.toSegmentId}:${tr.restriction}`,
        `转向限制引用的起始路段 ${tr.fromSegmentId} 不存在`)
    }
    if (!segmentIds.has(tr.toSegmentId)) {
      emit(issues, 'TURN_RESTRICTION', 'DANGLING_SEGMENT_REF', 'error',
        `${tr.nodeId}:${tr.fromSegmentId}:${tr.toSegmentId}:${tr.restriction}`,
        `转向限制引用的目标路段 ${tr.toSegmentId} 不存在`)
    }
  }

  for (const cw of ctx.crosswalks.values()) {
    if (!nodeIds.has(cw.nodeId)) {
      emit(issues, 'CROSSWALK', 'DANGLING_NODE_REF', 'error', cw.id,
        `人行横道 ${cw.id} 引用的节点 ${cw.nodeId} 不存在`)
    }
  }
}

// ============================================================
// 2–3. Directed connectors, conflicts and dead ends
// ============================================================

type Movements = ReturnType<typeof buildLaneMovements>

function checkMovements(ctx: ValidationContext, issues: ValidationIssue[], { junctions, invalid }: Movements): void {
  for (const c of ctx.laneConnectors.values()) {
    if (!invalid.has(c.id)) continue
    const from = ctx.lanes.get(c.fromLaneId)
    const to = ctx.lanes.get(c.toLaneId)
    const a = from && ctx.segments.get(from.segmentId)
    const b = to && ctx.segments.get(to.segmentId)
    if (!a || !b) continue
    const nodeId = sharedNodeId(a, b)
    emit(issues, 'LANE_CONNECTOR', nodeId ? 'INVALID_CONNECTOR_DIRECTION' : 'CROSS_NODE_CONNECTOR',
      'error', c.id, `连接器 ${c.fromLaneId} → ${c.toLaneId} ${nodeId ? '无法确定唯一的进口与出口' : '跨节点'}`,
      nodeId ?? (from?.direction === 'BACKWARD' ? a.startNodeId : a.endNodeId))
  }
  for (const a of ctx.laneArrows.values()) {
    if (ctx.lanes.has(a.laneId) && !junctions.get(a.nodeId)?.incoming.has(a.laneId)) {
      emit(issues, 'LANE_ARROW', 'INVALID_ARROW', 'error', a.laneId,
        `车道 ${a.laneId} 在节点 ${a.nodeId} 不是进口，箭头无效`, a.nodeId)
    }
  }
  for (const ban of ctx.turnRestrictions.values()) {
    if (ban.restriction === 'NONE') continue
    const j = junctions.get(ban.nodeId)
    const a = ctx.segments.get(ban.fromSegmentId)
    const b = ctx.segments.get(ban.toSegmentId)
    if (!a || !b) continue
    if (!j || ![...j.incoming.values()].some(r => r.lane.segmentId === a.id) ||
        ![...j.outgoing.values()].some(l => l.segmentId === b.id) ||
        turnBan[turnAt(ban.nodeId, a, b)] !== ban.restriction) {
      emit(issues, 'TURN_RESTRICTION', 'INVALID_TURN', 'warning', a.id,
        `节点 ${ban.nodeId} 的禁转与实际方向不符，请核对 ${a.id} → ${b.id}`, ban.nodeId)
    }
  }
  for (const [nodeId, junction] of junctions) {
    const reached = new Set<string>()
    for (const { lane, movements, exits, manual, directions } of junction.incoming.values()) {
      for (const id of exits) reached.add(id)
      for (const { link, direction, banned, excluded } of movements) {
        const label = `节点 ${nodeId} 的 ${lane.id} → ${link.toLaneId}（${turnLabel[direction]}）`
        if (banned) emit(issues, 'LANE_CONNECTOR', 'TURN_VS_CONNECTOR_CONFLICT', 'warning', link.id,
          label + '与禁转冲突', nodeId)
        if (excluded) emit(issues, 'LANE_CONNECTOR', 'ARROW_VS_CONNECTOR_CONFLICT', 'warning', link.id,
          label + '与手动箭头冲突', nodeId)
      }
      if (manual) {
        const missing = directions.filter(d => !movements.some(m => m.direction === d && !m.banned))
        if (missing.length) emit(issues, 'LANE_ARROW', 'INVALID_ARROW', 'warning', lane.id,
          `节点 ${nodeId} 的 ${lane.id} 没有可用的${missing.map(d => turnLabel[d]).join('、')}连接`, nodeId)
      }
      if (!exits.length) emit(issues, 'LANE_CONNECTOR', 'DEAD_END_INCOMING', 'warning', lane.id,
        `节点 ${nodeId} 的进口车道 ${lane.id} 无允许出口`, nodeId)
    }
    for (const id of junction.outgoing.keys()) {
      if (!reached.has(id)) emit(issues, 'LANE_CONNECTOR', 'DEAD_END_OUTGOING', 'warning', id,
        `节点 ${nodeId} 的出口车道 ${id} 无可达进口`, nodeId)
    }
  }
}

// ============================================================
// 4. Signal Phase Conflicts
// ============================================================

function checkSignalPhaseConflicts(ctx: ValidationContext, issues: ValidationIssue[], { junctions }: Movements): void {
  for (const light of ctx.trafficLights.values()) {
    const node = ctx.nodes.get(light.nodeId)
    if (!node) continue

    if (light.steps.length === 0) {
      emit(issues, 'TRAFFIC_LIGHT', 'SIGNAL_NO_STEPS', 'warning', light.id,
        `信号灯控制器 ${light.id} 无任何步阶定义`, light.nodeId)
    }

    const junction = junctions.get(node.id)
    const lanes = signalLanes(node, ctx.segments, junction
      ? [...junction.incoming.values()].map(row => row.lane) : ctx.lanes.values())
    const conflict = junction && signalConflicts(node.id, ctx.segments, junction)
    const sensors = new Set<string>()
    for (const [index, sensor] of light.sensors.entries()) {
      sensors.add(sensor.id)
      if (!lanes.has(sensor.laneId) || !Number.isFinite(sensor.detectionZoneLength) || sensor.detectionZoneLength <= 0) {
        emit(issues, 'SENSOR', 'SIGNAL_SENSOR', 'error', sensor.id,
          `节点 ${node.id} 的传感器 ${index + 1} 需选择进口车道并设置正检测长度`, node.id)
      }
    }

    const seenGreen = new Map<string, number>()
    for (const [index, step] of light.steps.entries()) {
      const report = (check: ValidationCheckId, message: string, severity: 'error' | 'warning' = 'error') =>
        emit(issues, 'TRAFFIC_LIGHT', check, severity, step.id,
          `节点 ${node.id} · 步阶 ${index + 1} · ${message}`, node.id)
      const error = timingError(step)
      if (error) report('SIGNAL_TIMING', error)
      if (!step.greenLanes.length) report('SIGNAL_EMPTY_GREEN', '尚未选择绿灯车道', 'warning')
      const bound = new Set<string>()
      for (const { sensorId, extensionSeconds } of step.sensorBindings) {
        if (!sensors.has(sensorId) || bound.has(sensorId) || !Number.isFinite(extensionSeconds) || extensionSeconds <= 0) {
          report('SIGNAL_BINDING', `请检查传感器 ${sensorId} 的绑定和延长秒数`)
        }
        bound.add(sensorId)
      }
      const active = new Set<string>()
      for (const gl of step.greenLanes) {
        const keys = [true,false].filter(left => allowsMovement(step,left)).map(left => JSON.stringify([gl,left]))
        const prev = keys.map(k => seenGreen.get(k)).find(Boolean)
        if (prev) {
          report('SIGNAL_DUPLICATE_GREEN_LANE', `车道 ${lanes.get(gl) ?? gl} 在步阶 ${prev} 和 ${index + 1} 中均设为绿灯`)
        } else {
          keys.forEach(k => seenGreen.set(k, index + 1))
        }
        if (!lanes.has(gl)) {
          report('SIGNAL_GREEN_LANE_NOT_AT_NODE', `绿灯车道 ${gl} 不是本节点进口`)
          continue
        }
        if (active.has(gl)) continue
        for (const other of active) {
          const reason = conflict?.(other, gl, step)
          if (reason) report('SIGNAL_MOVEMENT_CONFLICT', `${lanes.get(other)} 与 ${lanes.get(gl)} ${reason}`)
        }
        active.add(gl)
      }
    }
  }
}

// ============================================================
// Main Entry Point
// ============================================================

export function validateRules(ctx: ValidationContext): ValidationResult {
  const issues: ValidationIssue[] = []
  checkDanglingReferences(ctx, issues)
  const movements = buildLaneMovements(ctx, ctx.laneConnectors, ctx.turnRestrictions,
    {autoConnect:true, trafficLights:new Set([...ctx.trafficLights.values()].map(l=>l.nodeId))})
  checkMovements(ctx, issues, movements)
  checkSignalPhaseConflicts(ctx, issues, movements)
  return { issues, timestamp: Date.now() }
}

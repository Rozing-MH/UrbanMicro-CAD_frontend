import { validRanges } from '@/services/dividerRanges'
import { vehicleRule, vehicleTypes } from '@/services/laneRestrictions'
import type {
  RoadNetwork,
  TopologyData,
  LaneArrow,
  HalfEdge,
  RoadSegment,
} from '@/types/road-network'
import type {
  RuleData,
  TrafficRuleSetData,
  TrafficLightController,
  LaneRestriction,
  LaneArrowRule,
} from '@/types/traffic-rule'
import type { ODMatrix, VehicleMixConfig } from '@/types/simulation'
import { DEFAULT_VEHICLE_MIX } from '@/types/simulation'
import { laneArrowKey, createLanesForSegment, buildHalfEdgesForSegment } from '@/utils/roadGeometry'
import { readSection } from '@/services/legacySection'
import { legacyDefaultProfile } from '@/utils/roadProfiles'

// ============================================================
// 拓扑重建纯函数 — TopologyData → RoadNetwork (Map 结构)
// ============================================================

/** 归一化信控策略名：线缆格式 → 内部格式 */
export function normalizeTrafficLight(light: TrafficLightController): TrafficLightController {
  const strategy = light.strategy === 'FIXED_TIMING'
    ? 'FIXED'
    : light.strategy === 'SENSOR_ACTUATED'
      ? 'ACTUATED'
      : light.strategy
  return { ...light, strategy }
}

/** 归一化标线类型：线缆格式 → 内部格式 */
function normalizeMarkingType(type: LaneRestriction['markingType']): LaneRestriction['markingType'] {
  return type === 'SOLID_DOUBLE_YELLOW' ? 'DOUBLE_SOLID_YELLOW' : type
}

/** 归一化车道限制 */
export function normalizeLaneRestriction(restriction: LaneRestriction): LaneRestriction {
  if (restriction.markingRanges !== undefined && !validRanges(restriction.markingRanges)) {
    throw new Error('车道标线区间无效，请检查起终点、线型和重叠区间')
  }
  return {
    ...restriction,
    // 旧工程空数组表示不限车型，公交专用标志优先。
    ...vehicleRule(restriction.isBusOnly ? ['BUS'] :
      restriction.allowedVehicleTypes.length ? restriction.allowedVehicleTypes : [...vehicleTypes]),
    markingType: normalizeMarkingType(restriction.markingType),
  }
}

/** 修复 JSON 反序列化后损坏的路段数据 */
function sanitizeSegment(seg: RoadSegment, nodes: Map<string, { id: string; position: { x: number; y: number }; elevation: number }>): RoadSegment {
  // 1. 重建 centerLine：空/缺失时从节点位置生成
  if (!seg.centerLine || seg.centerLine.length < 2) {
    const startNode = nodes.get(seg.startNodeId)
    const endNode = nodes.get(seg.endNodeId)
    if (startNode && endNode) {
      seg.centerLine = [startNode.position, endNode.position]
    }
  }

  // 2. 修复 profile：缺失时用默认断面，缺少 totalWidth 时从车道+隔离带+人行道补算
  if (!seg.profile) {
    seg.profile = legacyDefaultProfile()
  } else {
    seg.profile = readSection(seg.profile)
  }
  if (!seg.profile.totalWidth || seg.profile.totalWidth <= 0) {
    let computedWidth = 0
    for (const lane of (seg.profile.lanes ?? [])) {
      computedWidth += lane.width ?? 0
    }
    computedWidth += seg.profile.median?.width ?? 0
    computedWidth += seg.profile.sidewalk?.leftWidth ?? 0
    computedWidth += seg.profile.sidewalk?.rightWidth ?? 0
    seg.profile.totalWidth = computedWidth > 0 ? computedWidth : legacyDefaultProfile().totalWidth
  }

  // 3. 修复 elevation：缺失时用默认值
  if (!seg.elevation || typeof seg.elevation.startZ !== 'number') {
    seg.elevation = { startZ: 0, endZ: 0, mode: 'GROUND' }
  }

  // 4. 清除损坏的 meshData：JSON 反序列化后 Float32Array 变成普通对象
  if (seg.meshData) {
    const { positions, normals, uvs, indices } = seg.meshData
    if (!(positions instanceof Float32Array) || !(normals instanceof Float32Array)
      || !(uvs instanceof Float32Array) || !(indices instanceof Uint32Array)
      || positions.length === 0) {
      seg.meshData = undefined
    }
  }

  // 5. 修复 length：0 或 NaN 时从 centerLine 重算
  if (!seg.length || !Number.isFinite(seg.length)) {
    if (seg.centerLine && seg.centerLine.length >= 2) {
      let len = 0
      for (let i = 1; i < seg.centerLine.length; i++) {
        const dx = seg.centerLine[i].x - seg.centerLine[i - 1].x
        const dy = seg.centerLine[i].y - seg.centerLine[i - 1].y
        len += Math.hypot(dx, dy)
      }
      seg.length = len
    } else {
      seg.length = 1
    }
  }

  return seg
}

/** 重建路网 Map 结构（含 auto-heal 缺失车道和半边） */
export function rebuildTopology(topologyData: TopologyData): RoadNetwork {
  const nodes = new Map(topologyData.nodes.map((n) => [n.id, n]))
  const segments = new Map(topologyData.segments.map((s) => [s.id, sanitizeSegment({...s}, nodes)]))
  const lanes = new Map(topologyData.lanes.map((l) => [l.id, l]))
  const laneArrows = new Map(
    (topologyData.laneArrows ?? []).map((a) => [laneArrowKey(a), { ...a, isManualOverride: a.isManualOverride ?? true }]),
  )
  const halfEdges = new Map(
    (topologyData.halfEdges ?? []).map((e) => [e.id, { ...e, laneIndex: e.laneIndex ?? 0 }]),
  )

  // Auto-heal：为缺少车道的路段补充车道
  for (const segment of segments.values()) {
    if (!hasSegmentLanes(segment, lanes)) {
      for (const lane of createLanesForSegment(segment)) {
        lanes.set(lane.id, lane)
      }
    }
  }

  // Auto-heal：为缺少半边的路段补充半边
  for (const segment of segments.values()) {
    for (const he of buildHalfEdgesForSegment(segment)) {
      if (!halfEdges.has(he.id)) {
        halfEdges.set(he.id, he)
      }
    }
  }

  return { nodes, segments, lanes, laneArrows, halfEdges }
}

/** 检查路段是否已有车道 */
function hasSegmentLanes(
  segment: RoadSegment,
  lanes: Map<string, { id: string; segmentId: string }>,
): boolean {
  for (const lane of lanes.values()) {
    if (lane.segmentId === segment.id) return true
  }
  return false
}

/** 重建规则数据（含 vehicleMix 提取和 pendingLaneArrows 路由） */
export function rebuildRules(ruleData: RuleData): {
  ruleSets: TrafficRuleSetData[]
  odMatrix: ODMatrix
  vehicleMix: VehicleMixConfig
  pendingLaneArrows: LaneArrow[]
} {
  // 扁平化 ruleSets 回全局结构（已归一化）
  const flatRestrictions = ruleData.ruleSets.flatMap((set) =>
    set.laneRestrictions.map((item) =>
      normalizeLaneRestriction({ ...item.restriction, laneId: item.laneId }),
    ),
  )
  const flatConnectors = ruleData.ruleSets.flatMap((set) => set.laneConnectors)
  const flatLights = ruleData.ruleSets.flatMap((set) =>
    set.trafficLight ? [normalizeTrafficLight(set.trafficLight)] : [],
  )
  const flatTurnRestrictions = ruleData.ruleSets.flatMap((set) => set.turnRestrictions)
  const flatLaneArrows: LaneArrowRule[] = ruleData.ruleSets.flatMap((set) => set.laneArrows)
  const flatCrosswalks = ruleData.ruleSets.flatMap((set) => set.crosswalks ?? [])

  // 重建归一化后的 ruleSets（供 trafficRuleStore.restoreRules 直接使用）
  const ruleSets: TrafficRuleSetData[] = ruleData.ruleSets.map((set) => ({
    nodeId: set.nodeId,
    nodeControlMode: set.nodeControlMode,
    crosswalkEnabled: set.crosswalkEnabled,
    turnRestrictions: set.turnRestrictions,
    laneArrows: set.laneArrows,
    laneConnectors: set.laneConnectors,
    trafficLight: set.trafficLight ? normalizeTrafficLight(set.trafficLight) : null,
    laneRestrictions: set.laneRestrictions.map((item) => ({
      laneId: item.laneId,
      restriction: normalizeLaneRestriction(item.restriction),
    })),
    crosswalks: set.crosswalks ?? [],
  }))

  // Bug Fix：提取 vehicleMix
  const vehicleMix = ruleData.odConfig?.vehicleMix ?? DEFAULT_VEHICLE_MIX

  // 从 odConfig 提取 OD 矩阵
  const odMatrix: ODMatrix = { pairs: ruleData.odConfig?.pairs ?? [] }

  // legacy 规则中的 laneArrows 需路由到 roadNetworkStore
  // LaneArrowRule → LaneArrow 转换（补充 isManualOverride）
  const pendingLaneArrows: LaneArrow[] = flatLaneArrows.map((a) => ({
    ...a,
    isManualOverride: a.isManualOverride ?? true,
  }))

  return { ruleSets, odMatrix, vehicleMix, pendingLaneArrows }
}

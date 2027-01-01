import type { Point2D, RoadNetwork } from '@/types/road-network'
import type { LaneArrowRule } from '@/types/traffic-rule'
import { VEHICLE_SPECS } from '@/types/simulation'
import type { ProjectPayload, SceneRebuildResult } from './types'
import type { SceneSerializer } from './scene-serializer'
import { validFurniture, validSectionCapabilities } from '@/utils/roadProfiles'
import { laneArrowKey } from '@/utils/roadGeometry'

export const EXPORT_FORMAT_VERSION = 1

function check(valid: unknown, field: string): asserts valid {
  if (!valid) throw new Error('无效的工程文件：' + field)
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function id(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function point(p: Point2D): boolean {
  return Number.isFinite(p?.x) && Number.isFinite(p?.y)
}

// 迁移会填充缺省值，Map 会合并同名项。这些检查必须在迁移前完成。
function checkEnvelope(file: unknown): asserts file is ProjectPayload & { name?: string; description?: string } {
  check(record(file) && record(file.topologyData) && record(file.ruleData), '缺少 topologyData 或 ruleData')
  check(file.formatVersion === undefined || file.formatVersion === EXPORT_FORMAT_VERSION, '不支持的文件版本')
  check(file.name === undefined || typeof file.name === 'string', '工程名称')
  check(file.description == null || typeof file.description === 'string', '工程描述')
  const topology = file.topologyData
  for (const key of ['nodes', 'segments', 'lanes', 'halfEdges']) {
    const list = topology[key]
    if (list === undefined && (key === 'lanes' || key === 'halfEdges')) continue
    check(Array.isArray(list), key)
    const ids = new Set<string>()
    for (const item of list) {
      check(record(item) && id(item.id) && !ids.has(item.id), key + ' 标识缺失或重复')
      ids.add(item.id)
    }
  }
  check(topology.laneArrows === undefined || Array.isArray(topology.laneArrows), '车道箭头')
  const rules = file.ruleData
  const flat = ['trafficLights', 'turnRestrictions', 'laneConnectors', 'laneRestrictions', 'crosswalks']
  check(Array.isArray(rules.ruleSets) || (rules.ruleSets === undefined &&
    flat.some(key => Array.isArray(rules[key])) &&
    flat.every(key => rules[key] === undefined || Array.isArray(rules[key]))), '规则列表')
  if (rules.odConfig !== undefined) {
    check(record(rules.odConfig) && Array.isArray(rules.odConfig.pairs), 'OD 配置')
  }
}

function checkArrow(arrow: LaneArrowRule, network: RoadNetwork): void {
  check(network.lanes.has(arrow.laneId) && network.nodes.has(arrow.nodeId) &&
    Array.isArray(arrow.allowedDirections) &&
    arrow.allowedDirections.every(d => ['LEFT','RIGHT','STRAIGHT','U_TURN'].includes(d)), '车道箭头')
}

function checkNetwork(network: RoadNetwork): void {
  const { nodes, segments, lanes, halfEdges, laneArrows } = network
  for (const n of nodes.values()) {
    check(point(n.position) && Number.isFinite(n.elevation) &&
      Array.isArray(n.polygonVertices) && n.polygonVertices.every(point), '节点坐标')
    check(n.hideStraightGuides === undefined || typeof n.hideStraightGuides === 'boolean', '直行辅助线开关')
    check(n.junctionLines === undefined || (Array.isArray(n.junctionLines) && n.junctionLines.every(line =>
      (line?.type === 'SOLID_WHITE' || line?.type === 'DASHED_WHITE') && point(line.start) && point(line.end) &&
      (line.control === undefined || point(line.control)) &&
      (line.control2 === undefined || (line.control !== undefined && point(line.control2))))), '路口标线')
    check(Array.isArray(n.connectedSegmentIds) && new Set(n.connectedSegmentIds).size === n.connectedSegmentIds.length &&
      n.connectedSegmentIds.every(key => {
        const s = segments.get(key)
        return s && (s.startNodeId === n.id || s.endNodeId === n.id)
      }), '节点连接表')
  }
  const laneSlots = new Set<string>()
  for (const lane of lanes.values()) {
    const def = segments.get(lane.segmentId)?.profile.lanes[lane.index]
    const slot = lane.segmentId + ':' + lane.index
    check(def && Number.isInteger(lane.index) && !laneSlots.has(slot) && lane.width === def.width &&
      lane.type === def.type && lane.direction === def.direction, '车道与断面不符')
    laneSlots.add(slot)
  }
  for (const s of segments.values()) {
    check(s.startNodeId !== s.endNodeId && nodes.get(s.startNodeId)?.connectedSegmentIds.includes(s.id) &&
      nodes.get(s.endNodeId)?.connectedSegmentIds.includes(s.id), '路段端点或连接表')
    check(Array.isArray(s.centerLine) && s.centerLine.length >= 2 && s.centerLine.every(point) &&
      (!s.controlPoint || point(s.controlPoint)) && s.length > 0 && Number.isFinite(s.elevation.startZ) &&
      Number.isFinite(s.elevation.endZ), '路段几何')
    const p = s.profile
    check([p.median?.width, p.sidewalk?.leftWidth, p.sidewalk?.rightWidth]
      .every(width => Number.isFinite(width) && width >= 0), '隔离带或人行道宽度')
    check(Number.isFinite(p.totalWidth) && p.totalWidth > 0 && Array.isArray(p.lanes) && p.lanes.length &&
      p.lanes.every((l, i) => laneSlots.has(s.id + ':' + i) && Number.isFinite(l.width) && l.width > 0 &&
        ['FORWARD','BACKWARD','BOTH'].includes(l.direction) && ['CAR','BUS','BIKE','TRAM'].includes(l.type)), '道路断面')
    check(validFurniture(s.furniture) && validSectionCapabilities(p), '断面匝道、设施或路口导向线')
  }
  for (const edge of halfEdges.values()) {
    const twin = halfEdges.get(edge.twinId)
    const segment = segments.get(edge.segmentId)
    check(segment && twin && twin.twinId === edge.id && twin.segmentId === edge.segmentId &&
      [segment.startNodeId, segment.endNodeId].includes(edge.originNodeId) && edge.originNodeId !== twin.originNodeId &&
      (!edge.nextId || halfEdges.has(edge.nextId)), '半边引用')
  }
  for (const arrow of laneArrows.values()) checkArrow(arrow, network)
}

function checkRules(scene: SceneRebuildResult): void {
  const { nodes, segments, lanes } = scene.network
  // 使用与各 Store 相同的键，阻止导入时静默覆盖重名规则。
  const seen = new Set<string>()
  function unique(kind: string, key: string): void {
    const k = kind + ':' + key
    check(id(key) && !seen.has(k), kind + ' 标识缺失或重复')
    seen.add(k)
  }
  for (const set of scene.ruleSets) {
    for (const key of ['laneConnectors','laneArrows','laneRestrictions','turnRestrictions','crosswalks'] as const) {
      check(Array.isArray(set[key]), key)
    }
    for (const a of set.laneArrows) {
      unique('车道箭头', laneArrowKey(a))
      checkArrow(a, scene.network)
    }
    for (const c of set.laneConnectors) {
      unique('车道连接器', c.id)
      check(lanes.has(c.fromLaneId) && lanes.has(c.toLaneId) && point(c.fromAnchor) && point(c.toAnchor), '车道连接器')
    }
    for (const { laneId, restriction } of set.laneRestrictions) {
      unique('车道限制', laneId)
      check(lanes.has(laneId) && Number.isFinite(restriction.speedLimit) &&
        Array.isArray(restriction.allowedVehicleTypes), '车道限制')
    }
    for (const t of set.turnRestrictions) {
      unique('转向限制', [t.nodeId, t.fromSegmentId, t.toSegmentId, t.restriction].join(':'))
      check(nodes.has(t.nodeId) && segments.has(t.fromSegmentId) && segments.has(t.toSegmentId), '转向限制')
    }
    for (const c of set.crosswalks ?? []) {
      unique('人行横道', c.id)
      check(nodes.has(c.nodeId), '人行横道')
    }
    const light = set.trafficLight
    if (!light) continue
    unique('信号灯', light.id)
    unique('信控节点', light.nodeId)
    check(nodes.has(light.nodeId) &&
      Array.isArray(light.sensors) && Array.isArray(light.steps), '信号灯')
    for (const sensor of light.sensors) check(id(sensor.id) && lanes.has(sensor.laneId), '传感器')
    for (const step of light.steps) {
      check(step.movement === undefined || ['ALL','LEFT','THROUGH'].includes(step.movement), '信号放行方向')
      check(Array.isArray(step.greenLanes) && step.greenLanes.every(l => lanes.has(l)) &&
        Array.isArray(step.sensorBindings) && step.sensorBindings.every(b => light.sensors.some(s => s.id === b.sensorId)), '信号相位')
    }
  }
  // 面板允许先添加空白 OD 对，再选择端点。
  for (const pair of scene.odMatrix.pairs) {
    check((pair.fromNodeId === '' || nodes.has(pair.fromNodeId)) && (pair.toNodeId === '' || nodes.has(pair.toNodeId)) &&
      Number.isFinite(pair.volumePerHour) && pair.volumePerHour >= 0, 'OD 对')
  }
  const ratios = scene.vehicleMix.ratios
  check(Array.isArray(ratios) && ratios.some(r => r.ratio > 0) && ratios.every(r => Object.hasOwn(VEHICLE_SPECS, r.type) &&
    Number.isFinite(r.ratio) && r.ratio >= 0), '车型配比')
}

/** 在临时数据中完成本地文件的解析、迁移和引用检查，成功后才允许替换编辑器状态。 */
export function readProjectFile(json: string, serializer: SceneSerializer) {
  try {
    return readProjectData(JSON.parse(json), serializer)
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error('无效的工程文件：JSON 解析失败')
    throw err
  }
}

export function readProjectData(file: unknown, serializer: SceneSerializer) {
  try {
    checkEnvelope(file)
    const scene = serializer.deserialize(file)
    check(scene.network.laneArrows.size === (file.topologyData.laneArrows?.length ?? 0), '车道箭头重复')
    checkNetwork(scene.network)
    checkRules(scene)
    return { scene, name: file.name, description: file.description }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('无效的工程文件')) throw err
    throw new Error('无效的工程文件：数据结构错误')
  }
}

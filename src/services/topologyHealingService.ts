import { roadEditing, junctionLimitMessage, shortPieceMessage, slopeLimit } from '@/services/roadEditing'
import { junctionLayout, rebaseJunction } from './junctionGeometry'
import type { Point2D, RoadNode, RoadSegment, RoadNetwork } from '@/types/road-network'
import { buildRoadPolygon, unionPolygons } from '@/adapters/Clipper2DAdapter'
import { overlapsRoad, polylineSelfIntersects, slopePercent, slopeWarning } from '@/services/drawingInteractionService'
import { RoadDrawTopologyError } from '@/services/roadTopologyError'
import { elevationAtArc, elevationAtPoint, sameElevation, type RoadPath } from './roadElevation'
import {
  distance,
  polylineLength,
  projectArcOnPolyline,
  projectOnPolyline,
  subPolyline,
} from '@/services/polylineGeometry'

// ============================================================
// Topology Healing Service
// Per detailed design: TopologyHealingService class
//   +healOnSegmentAdd(network, newSegment): void
//   +healOnSegmentRemove(network, segmentId): void
//   +splitIntersections(network): void
//   +mergeDegenerateNodes(network): void
// All methods are pure functions returning mutation descriptors.
// ============================================================

/** 旧数据缺少断面时的默认总宽度（米），与默认双车道断面一致 */
const DEFAULT_TOTAL_WIDTH = 8
/** 距路段端点小于该距离（米）时不打断，避免产生碎段 */
export const MIN_SPLIT_DISTANCE = 0.5
/** 端点接触容差上限（米），实际取 min(该值, 既有路段半宽) */
export const CONTACT_TOLERANCE_MAX = 2
/** 路口局部 ribbon 沿路段方向的额外延伸（米） */
export const JUNCTION_ARM_MARGIN = 1.0
/** 同一路段上距离小于该值（米）的打断点合并 */
const SPLIT_DEDUPE_DISTANCE = 0.1

export interface SplitResult {
  newNodes: RoadNode[]
  newSegments: RoadSegment[]
  removedSegmentIds: string[]
  // Half-edges that need to be created for new segments
  halfEdgeDefs: Array<{ id: string; originNodeId: string; twinId: string; nextId: string; segmentId: string; laneIndex: number }>
  // Half-edge IDs that should be removed (for replaced segments)
  removedHalfEdgeIds: string[]
}

/** 新路段自身的打断计划（按弧长升序） */
export interface NewSegmentSplitPlan {
  points: Point2D[]
  nodeIds: string[]
}

export interface AddHealResult extends SplitResult {
  /** 既有路段按中心线里程排列的替换段，用于迁移交规。 */
  splitHosts: Map<string, RoadSegment[]>
  /** 新路段内部需要打断的位置 */
  newSegmentSplits: NewSegmentSplitPlan
  /** 复用绘制端点节点建立 T 型连接的节点 id */
  tJunctionNodeIds: string[]
  /** 被吸附并入既有节点的绘制端点节点 id（不再落库） */
  mergedNodeIds: string[]
  /** 愈合后绘制段实际使用的端点节点 id（端点并入既有节点时会变化） */
  resolvedEndpointNodeIds: { start: string; end: string }
}

export interface RemoveHealResult {
  orphanNodeIds: string[]
  // Nodes whose connectedSegmentIds need updating after removal
  updatedNodes: Array<{ id: string; connectedSegmentIds: string[] }>
  // Half-edge IDs that should be removed for the deleted segment
  removedHalfEdgeIds: string[]
}

export interface SplitAtNodeResult {
  node: RoadNode
  seg1: RoadSegment
  seg2: RoadSegment
}

/** 一处打断点：point 为几何落点，nodeId 为打断后两侧共享的节点 */
export interface SplitPointInput {
  point: Point2D
  nodeId: string
  /** 节点由调用方落库（如绘制端点），拆分流程不重复创建 */
  nodeOwnedByCaller?: boolean
  /** 节点高程；缺省时按路段里程插值 */
  elevation?: number
}

export interface SplitSegmentsResult {
  /** 拆分后的路段（≥2 片）；空数组表示没有发生拆分 */
  segments: RoadSegment[]
  /** 为打断点新建的节点 */
  createdNodes: RoadNode[]
  appliedSplits: Array<{ point: Point2D; nodeId: string; arc: number }>
}

// ============================================================
// healOnSegmentAdd — detect intersections, auto-split both sides
// ============================================================

export function healOnSegmentAdd(
  newSegment: RoadSegment,
  network: RoadNetwork,
  genId: () => string,
  contactTolerance = CONTACT_TOLERANCE_MAX,
): AddHealResult {
  const result = createEmptyAddHealResult()
  result.resolvedEndpointNodeIds = { start: newSegment.startNodeId, end: newSegment.endNodeId }
  if (newSegment.centerLine.length < 2) return result

  const crossings = createCrossingPlanner(network, genId)
  for (const seg of network.segments.values()) {
    if (seg.id !== newSegment.id) crossings.scan(newSegment, seg, true)
  }
  const { splits: existingSplits, plannedNodes, lookup } = crossings.resolve()
  const drawnSplits = existingSplits.get(newSegment.id) ?? []
  existingSplits.delete(newSegment.id)
  const endpointOverrides = collectEndpointContacts(
    newSegment, network, existingSplits, result, contactTolerance,
  )

  applyExistingSplits(existingSplits, network, lookup, genId, result)
  applyDrawnSplits(newSegment, drawnSplits, endpointOverrides, lookup, genId, result)
  result.newNodes.push(...plannedNodes.values())
  result.newNodes = dedupeNodes(result.newNodes)

  return result
}

function createEmptyAddHealResult(): AddHealResult {
  return {
    splitHosts: new Map(),
    newNodes: [],
    newSegments: [],
    removedSegmentIds: [],
    halfEdgeDefs: [],
    removedHalfEdgeIds: [],
    newSegmentSplits: { points: [], nodeIds: [] },
    tJunctionNodeIds: [],
    mergedNodeIds: [],
    resolvedEndpointNodeIds: { start: '', end: '' },
  }
}

/** 只用米制小容差消除浮点误差，最短路段由切分校验单独处理。 */
const POINT_EPS = 1e-6

/** 原位调整只改变形状。产生新路口需要走建段流程，不能留下视觉相交但拓扑断开的道路。 */
export function reshapeWarning(
  source: RoadSegment, line: Point2D[], segments: Map<string, RoadSegment>,
  previous?: RoadSegment, settings = roadEditing,
): string | null {
  const length = polylineLength(line)
  if (line.length < 2 || !Number.isFinite(length) || length <= POINT_EPS) return '道路长度无效'
  // 只有同一段原位编辑可延续既有偏差。合并、换端接合与新建没有此基准。
  const original = previous?.id === source.id && previous.startNodeId === source.startNodeId &&
    previous.endNodeId === source.endNodeId ? previous : undefined
  const oldLength = original ? polylineLength(original.centerLine) : 0
  if (length < settings.minSegmentLength - POINT_EPS && (!original || length < oldLength - POINT_EPS)) {
    return `路段不能短于 ${settings.minSegmentLength}m，已有短段不能再缩短`
  }
  if (polylineSelfIntersects(line)) return '控制点使道路自相交或折返'
  const path = { centerLine: line, elevation: source.elevation }
  for (const other of segments.values()) {
    if (other.id === source.id) continue
    if (overlapsRoad(path, [other])) return '与已有道路重叠，请移动控制点'
    for (const point of findIntersections(line, other.centerLine)) {
      if (!sameElevation(elevationAtPoint(path, point), elevationAtPoint(other, point))) continue
      const id = findEndpointNodeWithin(other, point, POINT_EPS)
      if (id && id === findEndpointNodeWithin(source, point, POINT_EPS)) continue
      return '调整后会新增交叉，请改用画路工具生成路口'
    }
  }
  const { startZ, endZ, mode } = source.elevation
  const slope = slopePercent(startZ, endZ, length)
  const warning = slopeWarning(slope, slopeLimit(mode, settings))
  const before = original?.elevation
  if (warning && before?.mode === mode && (before.endZ - before.startZ) * (endZ - startZ) > 0 &&
    slope <= slopePercent(before.startZ, before.endZ, oldLength) + POINT_EPS) return null
  return warning
}

/** 直线预览只计算交点和间距，不创建实体或消耗正式 ID。提交时另校验完整拓扑。 */
export function straightJunctionPreview(
  path: RoadPath, network: Pick<RoadNetwork, 'segments' | 'nodes'>,
): { warning?: string; minGap?: number } {
  const line = path.centerLine
  const [start, end] = line
  const length = distance(start, end)
  const cuts = [0, length]
  let minGap: number | undefined
  for (const seg of network.segments.values()) {
    for (const point of findIntersections(line, seg.centerLine)) {
      const arc = distance(start, point)
      const z = elevationAtArc(path.elevation, arc, length)
      const hostZ = elevationAtPoint(seg, point)
      if (!sameElevation(z, hostZ)) {
        minGap = Math.min(minGap ?? Infinity, Math.abs(z - hostZ))
        continue
      }
      const atEnd = arc <= POINT_EPS || length - arc <= POINT_EPS
      const nodeId = findEndpointNodeWithin(seg, point, POINT_EPS)
      if (nodeId) {
        const degree = network.nodes.get(nodeId)?.connectedSegmentIds.length ?? 0
        if (degree + (atEnd ? 1 : 2) > roadEditing.maxJunctionArms) return { warning: junctionLimitMessage() }
      } else {
        if (!atEnd && roadEditing.maxJunctionArms < 4) return { warning: junctionLimitMessage() }
        const hostArc = projectArcOnPolyline(point, seg.centerLine)
        if (hostArc !== null && Math.min(hostArc, polylineLength(seg.centerLine) - hostArc)
          < roadEditing.minSegmentLength - POINT_EPS) return { warning: shortPieceMessage() }
      }
      if (!atEnd) cuts.push(arc)
    }
  }
  cuts.sort((a, b) => a - b)
  for (let i = 1; i < cuts.length; i++) {
    const gap = cuts[i] - cuts[i - 1]
    if (gap > POINT_EPS && gap < roadEditing.minSegmentLength - POINT_EPS) return { warning: shortPieceMessage() }
  }
  return { minGap }
}

interface Crossing {
  point: Point2D
  elevation: number
  segments: Set<RoadSegment>
  endpointId?: string
}

/** 同一位置先收集所有相交路段，最后再分配 ID，既有端点优先。 */
function createCrossingPlanner(network: RoadNetwork, genId: () => string) {
  const groups = new Map<string, Crossing[]>()

  function groupAt(point: Point2D, elevation: number): Crossing {
    const x = Math.floor(point.x / POINT_EPS)
    const y = Math.floor(point.y / POINT_EPS)
    // 落在相邻格内的同一交点也必须共用节点。
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const nearby = groups.get(`${x + dx},${y + dy}`)
        const hit = nearby?.find(g => distance(g.point, point) <= POINT_EPS && sameElevation(g.elevation, elevation))
        if (hit) return hit
      }
    }
    const key = `${x},${y}`
    const group: Crossing = { point, elevation, segments: new Set() }
    const bucket = groups.get(key) ?? []
    bucket.push(group)
    groups.set(key, bucket)
    return group
  }

  function scan(a: RoadSegment, b: RoadSegment, drawing = false): void {
    for (const point of findIntersections(a.centerLine, b.centerLine)) {
      const aEnd = findEndpointNodeWithin(a, point, POINT_EPS)
      const bEnd = findEndpointNodeWithin(b, point, POINT_EPS)
      // 绘制段两个端点由接触逻辑处理，包括端点合并及连续绘制返回值。
      if ((drawing && aEnd) || (aEnd && aEnd === bEnd)) continue
      const z = elevationAtPoint(a, point)
      if (!sameElevation(z, elevationAtPoint(b, point))) continue
      const group = groupAt(point, z)
      for (const id of [aEnd, bEnd]) {
        if (!id) continue
        const node = network.nodes.get(id)
        if (node && !sameElevation(node.elevation, z)) {
          throw new RoadDrawTopologyError('TOPOLOGY_INVALID', '交点与已有节点高程不一致，请检查路口')
        }
        if (group.endpointId && group.endpointId !== id) {
          throw new RoadDrawTopologyError('TOPOLOGY_INVALID', '交点存在多个重合节点，请先检查路口')
        }
        group.endpointId = id
      }
      if (!aEnd) group.segments.add(a)
      if (!bEnd) group.segments.add(b)
    }
  }

  function resolve() {
    const splits = new Map<string, SplitPointInput[]>()
    const plannedNodes = new Map<string, RoadNode>()
    const lookup = new Map(network.nodes)
    for (const bucket of groups.values()) {
      for (const { point, elevation, segments, endpointId } of bucket) {
        if (!segments.size) continue
        const degree = endpointId ? network.nodes.get(endpointId)?.connectedSegmentIds.length ?? 0 : 0
        if (degree + 2 * segments.size > roadEditing.maxJunctionArms) {
          throw new RoadDrawTopologyError('JUNCTION_LIMIT', junctionLimitMessage())
        }
        const nodeId = endpointId ?? genId()
        if (!endpointId) {
          const node = createNode(nodeId, point, elevation)
          plannedNodes.set(nodeId, node)
          lookup.set(nodeId, node)
        }
        for (const seg of segments) addUniqueSplit(splits, seg.id, { point, nodeId })
      }
    }
    return { splits, plannedNodes, lookup }
  }

  return { scan, resolve }
}

/** 每个绘制端点先确定最终复用的节点，再统一打断其经过的宿主，避免依赖遍历顺序。 */
function collectEndpointContacts(
  newSegment: RoadSegment,
  network: RoadNetwork,
  existingSplits: Map<string, SplitPointInput[]>,
  result: AddHealResult,
  contactTolerance: number,
) {
  const overrides = new Map<'start' | 'end', { nodeId: string; position: Point2D }>()
  const line = newSegment.centerLine
  const endpoints = [
    { which: 'start', nodeId: newSegment.startNodeId, point: line[0], elevation: newSegment.elevation.startZ },
    { which: 'end', nodeId: newSegment.endNodeId, point: line[line.length - 1], elevation: newSegment.elevation.endZ },
  ] as const

  for (const ep of endpoints) {
    const hosts: RoadSegment[] = []
    for (const seg of network.segments.values()) {
      if (seg.id === newSegment.id || seg.startNodeId === ep.nodeId || seg.endNodeId === ep.nodeId) continue
      const halfWidth = (seg.profile?.totalWidth ?? DEFAULT_TOTAL_WIDTH) / 2
      const tolerance = Math.min(contactTolerance, halfWidth)
      const projection = projectOnPolyline(ep.point, seg.centerLine)
      if (!projection || distance(projection, ep.point) > tolerance) continue
      if (!sameElevation(ep.elevation, elevationAtPoint(seg, projection))) continue
      const nearId = findEndpointNodeWithin(seg, projection, Math.min(tolerance, MIN_SPLIT_DISTANCE))
      if (!nearId) {
        hosts.push(seg)
        continue
      }
      if (!isDedicatedEndpointNode(network, ep.nodeId, newSegment.id)) continue
      const nearNode = network.nodes.get(nearId)
      if (nearNode && !sameElevation(ep.elevation, nearNode.elevation)) continue
      const previous = overrides.get(ep.which)
      if (previous && previous.nodeId !== nearId) {
        throw new RoadDrawTopologyError('TOPOLOGY_INVALID', '落点存在多个重合节点，请先检查路口')
      }
      const position = network.nodes.get(nearId)?.position ?? projection
      overrides.set(ep.which, { nodeId: nearId, position: { ...position } })
    }
    const override = overrides.get(ep.which)
    if (override) result.mergedNodeIds.push(ep.nodeId)
    const nodeId = override?.nodeId ?? ep.nodeId
    for (const host of hosts) {
      addUniqueSplit(existingSplits, host.id, {
        point: override?.position ?? ep.point, nodeId, nodeOwnedByCaller: true, elevation: ep.elevation,
      })
    }
    if (hosts.length) result.tJunctionNodeIds.push(nodeId)
  }
  return overrides
}

/** 几何层可能过滤过近或重复的切点。不能只提交其中一侧。 */
function checkedSplit(
  segment: RoadSegment, splits: SplitPointInput[], nodes: Map<string, RoadNode>, genId: () => string,
): SplitSegmentsResult {
  const result = splitSegmentAtPoints(segment, splits, nodes, genId)
  if (splits.length && (result.appliedSplits.length !== splits.length ||
      result.segments.length !== splits.length + 1 ||
      result.segments.some(piece => piece.length < roadEditing.minSegmentLength - POINT_EPS))) {
    throw new RoadDrawTopologyError('SPLIT_TOO_CLOSE', shortPieceMessage())
  }
  return result
}

function applyExistingSplits(
  existingSplits: Map<string, SplitPointInput[]>,
  network: RoadNetwork,
  lookup: Map<string, RoadNode>,
  genId: () => string,
  result: AddHealResult,
): void {
  for (const [segId, splits] of existingSplits) {
    const seg = network.segments.get(segId)
    if (!seg) continue
    const split = checkedSplit(seg, splits, lookup, genId)
    if (split.segments.length === 0) continue
    result.removedSegmentIds.push(segId)
    result.splitHosts.set(segId, split.segments)
    result.removedHalfEdgeIds.push(`${segId}:he:forward`, `${segId}:he:backward`)
    result.newSegments.push(...split.segments)
    result.newNodes.push(...split.createdNodes)
    pushHalfEdges(split.segments, result)
  }
}

function applyDrawnSplits(
  newSegment: RoadSegment,
  drawnSplits: SplitPointInput[],
  endpointOverrides: Map<'start' | 'end', { nodeId: string; position: Point2D }>,
  lookup: Map<string, RoadNode>,
  genId: () => string,
  result: AddHealResult,
): void {
  const split = checkedSplit(newSegment, drawnSplits, lookup, genId)
  const pieces = split.segments.length > 0 ? split.segments : [cloneSegment(newSegment)]

  const startOverride = endpointOverrides.get('start')
  const endOverride = endpointOverrides.get('end')
  if (startOverride) {
    pieces[0] = retargetEndpoint(pieces[0], 'start', startOverride.nodeId, startOverride.position)
  }
  if (endOverride) {
    pieces[pieces.length - 1] = retargetEndpoint(
      pieces[pieces.length - 1], 'end', endOverride.nodeId, endOverride.position,
    )
  }

  result.removedSegmentIds.push(newSegment.id)
  result.removedHalfEdgeIds.push(`${newSegment.id}:he:forward`, `${newSegment.id}:he:backward`)
  result.newSegments.push(...pieces)
  result.newNodes.push(...split.createdNodes)
  pushHalfEdges(pieces, result)
  result.newSegmentSplits = {
    points: split.appliedSplits.map((s) => ({ ...s.point })),
    nodeIds: split.appliedSplits.map((s) => s.nodeId),
  }
  result.resolvedEndpointNodeIds = {
    start: pieces[0].startNodeId,
    end: pieces[pieces.length - 1].endNodeId,
  }
}

function pushHalfEdges(segments: RoadSegment[], result: SplitResult): void {
  for (const seg of segments) {
    result.halfEdgeDefs.push(
      { id: `${seg.id}:he:forward`, originNodeId: seg.startNodeId, twinId: `${seg.id}:he:backward`, nextId: '', segmentId: seg.id, laneIndex: 0 },
      { id: `${seg.id}:he:backward`, originNodeId: seg.endNodeId, twinId: `${seg.id}:he:forward`, nextId: '', segmentId: seg.id, laneIndex: 0 },
    )
  }
}

function dedupeNodes(nodes: RoadNode[]): RoadNode[] {
  const seen = new Map<string, RoadNode>()
  for (const node of nodes) {
    if (!seen.has(node.id)) seen.set(node.id, node)
  }
  return Array.from(seen.values())
}

// ============================================================
// healOnSegmentRemove — recalculate topology after segment delete
// Cross intersection → T intersection degradation, orphan node cleanup
// ============================================================

export function healOnSegmentRemove(
  segmentId: string,
  network: RoadNetwork,
): RemoveHealResult {
  const result: RemoveHealResult = { orphanNodeIds: [], updatedNodes: [], removedHalfEdgeIds: [] }

  // Half-edges for the removed segment
  result.removedHalfEdgeIds.push(`${segmentId}:he:forward`, `${segmentId}:he:backward`)

  const seg = network.segments.get(segmentId)
  if (!seg) return result

  // Check endpoint nodes for degradation
  for (const nodeId of [seg.startNodeId, seg.endNodeId]) {
    const node = network.nodes.get(nodeId)
    if (!node) continue
    const remaining = node.connectedSegmentIds.filter(id => id !== segmentId)
    if (remaining.length === 0) {
      result.orphanNodeIds.push(nodeId)
    } else {
      result.updatedNodes.push({ id: nodeId, connectedSegmentIds: remaining })
    }
  }

  return result
}

// ============================================================
// splitIntersections — scan all segments for pairwise intersections
// ============================================================

export function splitIntersections(
  network: RoadNetwork,
  genId: () => string,
): SplitResult {
  const result = createEmptyAddHealResult()
  const segments = [...network.segments.values()]
  const crossings = createCrossingPlanner(network, genId)
  for (let i = 0; i < segments.length; i++) {
    for (let j = i + 1; j < segments.length; j++) crossings.scan(segments[i], segments[j])
  }
  const { splits, plannedNodes, lookup } = crossings.resolve()
  applyExistingSplits(splits, network, lookup, genId, result)
  result.newNodes.push(...plannedNodes.values())
  return result
}

// ============================================================
// mergeDegenerateNodes — merge orphan nodes and co-located nodes
// ============================================================

export function mergeDegenerateNodes(network: RoadNetwork): string[] {
  const orphans: string[] = []
  for (const [id, node] of network.nodes) {
    if (node.connectedSegmentIds.length === 0) {
      orphans.push(id)
    }
  }
  return orphans
}

// ============================================================
// recalculateBoundary — local junction pavement for a node
// 优先使用与相邻路面共边的切口，无法分离切口时沿用局部并集。
// ============================================================

/** 断面预览与命令共用。只计算候选节点，写入由调用方负责。 */
export function sectionBoundary(
  node: RoadNode, nodes: Map<string,RoadNode>, previous: Map<string,RoadSegment>, segments: Map<string,RoadSegment>,
): RoadNode {
  const polygonVertices = recalculateBoundary(node.id,nodes,segments)
  return rebaseJunction(node,{...node,polygonVertices},previous,segments)
}

export function recalculateBoundary(
  nodeId: string,
  nodes: Map<string, RoadNode>,
  segments: Map<string, RoadSegment>,
): Point2D[] {
  const node = nodes.get(nodeId)
  if (!node || node.connectedSegmentIds.length < 2) return []

  const layout = junctionLayout(node, segments)
  if (layout) return layout.vertices
  return legacyBoundary(node,segments)
}

export function legacyBoundary(node: RoadNode, segments: Map<string,RoadSegment>): Point2D[] {
  // 极短或锐角路臂没有互不相交的切口时保留旧铺面。
  const ribbons: Point2D[][] = []
  for (const segId of node.connectedSegmentIds) {
    const seg = segments.get(segId)
    if (!seg) continue
    // 从快照/模板加载的旧数据可能缺少 profile，退化为默认双车道宽度
    const halfWidth = (seg.profile?.totalWidth ?? DEFAULT_TOTAL_WIDTH) / 2
    const ribbon = buildLocalRibbon(seg, node.position, halfWidth)
    if (ribbon.length >= 3) ribbons.push(ribbon)
  }

  if (ribbons.length < 2) return []

  // Iteratively union all local ribbons; failure → 不画畸形铺面
  let merged = ribbons[0]
  for (let i = 1; i < ribbons.length; i++) {
    const union = unionPolygons([merged], [ribbons[i]])
    if (union.length === 0) return []
    merged = union.reduce((a, b) => a.length >= b.length ? a : b)
  }

  return merged
}

/** 截取路段靠近节点的局部中心线（长度 = min(路段长, 半宽 + 余量)）生成 ribbon */
export function buildLocalRibbon(
  segment: RoadSegment,
  nodePosition: Point2D,
  halfWidth: number,
): Point2D[] {
  const centerLine = segment.centerLine
  if (centerLine.length < 2 || halfWidth <= 0) return []
  const oriented = distance(centerLine[0], nodePosition) <= distance(centerLine[centerLine.length - 1], nodePosition)
    ? centerLine
    : [...centerLine].reverse()
  const totalLength = polylineLength(oriented)
  const reach = Math.min(totalLength, halfWidth + JUNCTION_ARM_MARGIN)
  const trimmed = trimFromStart(oriented, reach)
  if (trimmed.length < 2) return []
  // 首点固定到节点位置，保证铺面以节点为中心
  trimmed[0] = { ...nodePosition }
  return buildRoadPolygon(trimmed, halfWidth)
}

/** 从折线起点截取指定弧长（末端插值），返回新数组 */
function trimFromStart(points: Point2D[], maxLength: number): Point2D[] {
  if (points.length < 2) return points.map((p) => ({ ...p }))
  const out: Point2D[] = [{ ...points[0] }]
  let accumulated = 0
  for (let i = 0; i < points.length - 1; i++) {
    const segLength = distance(points[i], points[i + 1])
    if (accumulated + segLength >= maxLength) {
      const t = segLength < 1e-10 ? 0 : (maxLength - accumulated) / segLength
      out.push({
        x: points[i].x + (points[i + 1].x - points[i].x) * t,
        y: points[i].y + (points[i + 1].y - points[i].y) * t,
      })
      return out
    }
    accumulated += segLength
    out.push({ ...points[i + 1] })
  }
  return out
}

// ============================================================
// Segment Intersection
// ============================================================

function lineSegmentIntersection(
  p1: Point2D, p2: Point2D,
  p3: Point2D, p4: Point2D,
): Point2D | null {
  const d1x = p2.x - p1.x
  const d1y = p2.y - p1.y
  const d2x = p4.x - p3.x
  const d2y = p4.y - p3.y
  const cross = d1x * d2y - d1y * d2x
  if (Math.abs(cross) < 1e-10) return null
  const t = ((p3.x - p1.x) * d2y - (p3.y - p1.y) * d2x) / cross
  const u = ((p3.x - p1.x) * d1y - (p3.y - p1.y) * d1x) / cross
  // 采样线段的端点也可能是整条道路的内部交点。只容许米制浮点误差。
  const tEps = POINT_EPS / Math.hypot(d1x, d1y)
  const uEps = POINT_EPS / Math.hypot(d2x, d2y)
  if (t >= -tEps && t <= 1 + tEps && u >= -uEps && u <= 1 + uEps) {
    const ratio = Math.min(1, Math.max(0, t))
    return { x: p1.x + ratio * d1x, y: p1.y + ratio * d1y }
  }
  return null
}

function findIntersections(
  newCenterLine: Point2D[],
  existingCenterLine: Point2D[],
): Point2D[] {
  const results: Point2D[] = []
  for (let i = 0; i < newCenterLine.length - 1; i++) {
    for (let j = 0; j < existingCenterLine.length - 1; j++) {
      const pt = lineSegmentIntersection(
        newCenterLine[i], newCenterLine[i + 1],
        existingCenterLine[j], existingCenterLine[j + 1],
      )
      if (pt) results.push(pt)
    }
  }
  return results
}

// ============================================================
// Split Segment at Points
// ============================================================

/**
 * 按弧长升序一次性切分路段（多打断点不会互相漂移）。
 * 返回空 segments 表示没有发生拆分（无有效打断点 / 过短）。
 */
export function splitSegmentAtPoints(
  segment: RoadSegment,
  splits: SplitPointInput[],
  nodes: Map<string, RoadNode>,
  genId: () => string,
): SplitSegmentsResult {
  const empty: SplitSegmentsResult = { segments: [], createdNodes: [], appliedSplits: [] }
  const centerLine = segment.centerLine
  if (centerLine.length < 2 || splits.length === 0) return empty
  const totalLength = polylineLength(centerLine)
  if (totalLength <= MIN_SPLIT_DISTANCE * 2) return empty

  const projected = projectSplitPoints(centerLine, splits, nodes, totalLength)
  if (projected.length === 0) return empty
  projected.sort((a, b) => a.arc - b.arc)

  const boundaries = [0, ...projected.map((p) => p.arc), totalLength]
  const positions: Point2D[] = [{ ...centerLine[0] }, ...projected.map((p) => ({ ...p.position })), { ...centerLine[centerLine.length - 1] }]
  const nodeIds = [segment.startNodeId, ...projected.map((p) => p.input.nodeId), segment.endNodeId]
  const elevationAt = (idx: number): number => resolveBoundaryElevation(segment, idx, boundaries, projected, nodes, totalLength)

  const createdNodes = collectSplitNodes(nodeIds, positions, boundaries, projected, nodes, elevationAt)
  const segments: RoadSegment[] = []
  for (let i = 0; i < boundaries.length - 1; i++) {
    const pieceLine = subPolyline(centerLine, boundaries[i], boundaries[i + 1])
    if (pieceLine.length < 2) continue
    pieceLine[0] = { ...positions[i] }
    pieceLine[pieceLine.length - 1] = { ...positions[i + 1] }
    segments.push({
      ...segment,
      id: genId(),
      startNodeId: nodeIds[i],
      endNodeId: nodeIds[i + 1],
      centerLine: pieceLine,
      length: polylineLength(pieceLine),
      elevation: { startZ: elevationAt(i), endZ: elevationAt(i + 1), mode: segment.elevation.mode },
      // 拆分后的半段不能用原路段 meshData；曲线段拆分为折线
      meshData: undefined,
      isCurved: false,
      controlPoint: undefined,
    })
  }

  return {
    segments,
    createdNodes,
    appliedSplits: projected.map((p) => ({ point: { ...p.position }, nodeId: p.input.nodeId, arc: p.arc })),
  }
}

interface ProjectedSplit {
  arc: number
  position: Point2D
  input: SplitPointInput
}

function projectSplitPoints(
  centerLine: Point2D[],
  splits: SplitPointInput[],
  nodes: Map<string, RoadNode>,
  totalLength: number,
): ProjectedSplit[] {
  const projected: ProjectedSplit[] = []
  for (const input of splits) {
    const arc = projectArcOnPolyline(input.point, centerLine)
    if (arc === null) continue
    if (arc < MIN_SPLIT_DISTANCE || arc > totalLength - MIN_SPLIT_DISTANCE) continue
    if (projected.some((p) => Math.abs(p.arc - arc) < SPLIT_DEDUPE_DISTANCE)) continue
    const node = nodes.get(input.nodeId)
    projected.push({ arc, position: node ? { ...node.position } : { ...input.point }, input })
  }
  return projected
}

function resolveBoundaryElevation(
  segment: RoadSegment,
  idx: number,
  boundaries: number[],
  projected: ProjectedSplit[],
  nodes: Map<string, RoadNode>,
  totalLength: number,
): number {
  if (idx === 0) return segment.elevation.startZ
  if (idx === boundaries.length - 1) return segment.elevation.endZ
  const input = projected[idx - 1]
  const node = nodes.get(input.input.nodeId)
  if (node) return node.elevation
  if (typeof input.input.elevation === 'number') return input.input.elevation
  return elevationAtArc(segment.elevation, input.arc, totalLength)
}

function collectSplitNodes(
  nodeIds: string[],
  positions: Point2D[],
  boundaries: number[],
  projected: ProjectedSplit[],
  nodes: Map<string, RoadNode>,
  elevationAt: (idx: number) => number,
): RoadNode[] {
  const created: RoadNode[] = []
  for (let idx = 1; idx < nodeIds.length - 1; idx++) {
    const nodeId = nodeIds[idx]
    const input = projected[idx - 1].input
    if (input.nodeOwnedByCaller || nodes.has(nodeId)) continue
    if (created.some((n) => n.id === nodeId)) continue
    created.push(createNode(nodeId, positions[idx], elevationAt(idx)))
  }
  return created
}

/**
 * 用指定节点 id 打断路段（T 型连接复用端点节点，避免重合双节点）。
 * 落点过短或路段不存在时返回 null。
 */
export function splitSegmentAtNode(
  segment: RoadSegment,
  point: Point2D,
  nodeId: string,
  nodes: Map<string, RoadNode>,
  genId: () => string,
): SplitAtNodeResult | null {
  const split = splitSegmentAtPoints(segment, [{ point, nodeId }], nodes, genId)
  if (split.segments.length !== 2) return null
  const node = nodes.get(nodeId) ?? split.createdNodes.find((n) => n.id === nodeId)
  if (!node) return null
  return { node, seg1: split.segments[0], seg2: split.segments[1] }
}

/** 兼容旧调用：自动生成打断节点 id */
export function splitSegmentAtPoint(
  segment: RoadSegment,
  point: Point2D,
  nodes: Map<string, RoadNode>,
  genId: () => string,
): SplitAtNodeResult | null {
  return splitSegmentAtNode(segment, point, genId(), nodes, genId)
}

/**
 * 规划在既有路段上的落点节点（纯查询，不修改任何状态）。
 * 无法投影或距路段端点不足 MIN_SPLIT_DISTANCE 时返回 null。
 */
export function planSegmentNode(
  segment: RoadSegment,
  point: Point2D,
): { projection: Point2D; elevation: number; arc: number; length: number } | null {
  const centerLine = segment.centerLine
  if (centerLine.length < 2) return null
  const projected = projectOnPolyline(point, centerLine)
  if (!projected) return null
  // 屏幕反投影可能让同一采样点出现微米以内的漂移，切分时保留其原始坐标。
  const projection = centerLine.find(p => distance(p, projected) <= POINT_EPS) ?? projected
  const length = polylineLength(centerLine)
  const arc = projectArcOnPolyline(projection, centerLine)
  if (arc === null) return null
  if (arc < MIN_SPLIT_DISTANCE || arc > length - MIN_SPLIT_DISTANCE) return null
  return { projection, elevation: elevationAtArc(segment.elevation, arc, length), arc, length }
}

// ============================================================
// Helpers
// ============================================================

function createNode(id: string, position: Point2D, elevation: number): RoadNode {
  return {
    id,
    position: { ...position },
    elevation,
    controlMode: 'NONE',
    connectedSegmentIds: [],
    polygonVertices: [],
  }
}

function cloneSegment(segment: RoadSegment): RoadSegment {
  return {
    ...segment,
    centerLine: segment.centerLine.map((p) => ({ ...p })),
    elevation: { ...segment.elevation },
  }
}

/** 把片段端点改接到既有节点（合并/吸附） */
function retargetEndpoint(
  segment: RoadSegment,
  which: 'start' | 'end',
  nodeId: string,
  position: Point2D,
): RoadSegment {
  const centerLine = segment.centerLine.map((p) => ({ ...p }))
  if (centerLine.length < 2) return segment
  if (which === 'start') {
    centerLine[0] = { ...position }
    return { ...segment, startNodeId: nodeId, centerLine, length: polylineLength(centerLine), meshData: undefined }
  }
  centerLine[centerLine.length - 1] = { ...position }
  return { ...segment, endNodeId: nodeId, centerLine, length: polylineLength(centerLine), meshData: undefined }
}

function addUniqueSplit(
  target: Map<string, SplitPointInput[]>,
  segmentId: string,
  input: SplitPointInput,
): void {
  const list = target.get(segmentId) ?? []
  if (list.some((s) => s.nodeId === input.nodeId)) return
  list.push(input)
  target.set(segmentId, list)
}


/** 距路段端点半径内的节点 id（用于避免碎段/合并节点） */
function findEndpointNodeWithin(segment: RoadSegment, point: Point2D, radius: number): string | null {
  const centerLine = segment.centerLine
  if (centerLine.length < 2) return null
  if (distance(centerLine[0], point) <= radius) return segment.startNodeId
  if (distance(centerLine[centerLine.length - 1], point) <= radius) return segment.endNodeId
  return null
}

/** 端点节点是否只属于当前绘制段（其余情况合并会破坏既有连接） */
function isDedicatedEndpointNode(network: RoadNetwork, nodeId: string, segmentId: string): boolean {
  const node = network.nodes.get(nodeId)
  if (!node) return true
  return node.connectedSegmentIds.every((id) => id === segmentId)
}

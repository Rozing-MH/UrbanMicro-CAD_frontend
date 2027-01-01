import { roadEditing, junctionLimitMessage, shortPieceMessage } from '@/services/roadEditing'
import { checkRampFit, rebaseJunction } from '@/services/junctionGeometry'
import type { Point2D, RoadNetwork, RoadNode, RoadSegment } from '@/types/road-network'
import { buildHalfEdgesForSegment, createLanesForSegment, laneArrowKey } from '@/utils/roadGeometry'
import { healOnSegmentAdd, planSegmentNode, recalculateBoundary, splitSegmentAtPoints } from '@/services/topologyHealingService'
import { inspectDrawPath, overlapsRoad, polylineLength } from '@/services/drawingInteractionService'
import { RoadDrawTopologyError } from '@/services/roadTopologyError'
import { elevationAtPoint, sameElevation } from '@/services/roadElevation'

/**
 * 画路时落在既有路段上的打断点（中途节点）。
 * 打断在建段命令内执行，确保撤销时与路段本身一起回滚。
 */
export interface SegmentSplitPlacement {
  hostSegmentId: string
  /** 路段中心线上的落点（已投影） */
  point: Point2D
  /** 打断后两侧共享的节点 id，由调用方预先规划（未落库） */
  nodeId: string
  /** 节点高程；缺省时按里程插值 */
  elevation?: number
}

export { RoadDrawTopologyError, type RoadDrawTopologyErrorCode } from '@/services/roadTopologyError'

export interface DrawRoadTopologyInput {
  segment: RoadSegment
  startNode: RoadNode
  endNode: RoadNode
  newStartNode: boolean
  newEndNode: boolean
  startSplit?: SegmentSplitPlacement
  endSplit?: SegmentSplitPlacement
}

export interface DrawRoadTopologyResult {
  network: RoadNetwork
  splitHosts: Map<string, RoadSegment[]>
  /** 愈合后绘制段实际使用的端点节点 id（端点并入既有节点时会变化） */
  resolvedEndpointNodeIds: { start: string; end: string }
  /** 需要重算路口边界的节点 */
  affectedNodeIds: string[]
}

/** 复制五张表的外壳；表内实体按不可变约定复用，命令中不原地修改 */
export function captureRoadNetwork(network: RoadNetwork): RoadNetwork {
  return {
    nodes: new Map(network.nodes),
    segments: new Map(network.segments),
    lanes: new Map(network.lanes),
    laneArrows: new Map(network.laneArrows),
    halfEdges: new Map(network.halfEdges),
  }
}

/**
 * 在副本上规划一次画路的完整拓扑结果：
 * 先按落点打断既有路段，再对新路段做交点/T 型愈合，最后重建节点连接关系。
 * 纯函数：不修改 base，失败时抛 RoadDrawTopologyError。
 */
export function planDrawRoadTopology(
  base: RoadNetwork,
  input: DrawRoadTopologyInput,
  genId: () => string,
): DrawRoadTopologyResult {
  const planned = captureRoadNetwork(base)
  const affected = new Set<string>()
  const { reason, length } = inspectDrawPath(input.segment.centerLine, input.segment.elevation)
  if (reason) {
    throw new RoadDrawTopologyError(length < roadEditing.minSegmentLength - 1e-6 ? 'SPLIT_TOO_CLOSE' : 'TOPOLOGY_INVALID', reason)
  }
  if (overlapsRoad(input.segment, base.segments.values())) {
    throw new RoadDrawTopologyError('TOPOLOGY_INVALID', '与已有道路重叠，请换个方向')
  }

  const splitHosts = new Map<string, RoadSegment[]>()
  applySegmentSplits(planned, input, affected, genId, splitHosts)
  // 编辑器已完成屏幕吸附。只合并实际接触的端点，避免 Alt/F6 关闭吸附后再次移动落点。
  const heal = healOnSegmentAdd(input.segment, planned, genId, 1e-6)
  // 一个宿主也可能先被吸附点切开，之后子段又被绘制线穿过。
  for (const [id, pieces] of splitHosts) {
    splitHosts.set(id, pieces.flatMap(piece => heal.splitHosts.get(piece.id) ?? [piece]))
  }
  for (const [id, pieces] of heal.splitHosts) {
    if (base.segments.has(id)) splitHosts.set(id, pieces)
  }
  applyHealResult(planned, input, heal, affected)
  finishTopology(base, planned, affected, splitHosts, heal.mergedNodeIds)
  return {
    network: planned,
    splitHosts,
    resolvedEndpointNodeIds: { ...heal.resolvedEndpointNodeIds },
    affectedNodeIds: Array.from(affected),
  }
}

export function planInsertNode(base: RoadNetwork, hostId: string, point: Point2D, nodeId: string, genId: () => string) {
  const network = captureRoadNetwork(base)
  const host = network.segments.get(hostId)
  if (!host || network.nodes.has(nodeId)) throw new RoadDrawTopologyError('HOST_CHANGED', '该路段已变化，请重新选择')
  const plan = planSegmentNode(host, point)
  if (!plan || Math.min(plan.arc, plan.length - plan.arc) < roadEditing.minSegmentLength - 1e-6) {
    throw new RoadDrawTopologyError('SPLIT_TOO_CLOSE', shortPieceMessage())
  }
  const split = splitSegmentAtPoints(host, [{ point: plan.projection, nodeId }], network.nodes, genId)
  if (split.segments.length !== 2 || split.createdNodes.length !== 1) {
    throw new RoadDrawTopologyError('TOPOLOGY_INVALID', '无法在此处添加节点')
  }
  network.nodes.set(nodeId, split.createdNodes[0])
  removeSegment(network, hostId)
  for (const piece of split.segments) addSegment(network, piece)
  const splitHosts = new Map([[hostId, split.segments]])
  finishTopology(base, network, new Set([host.startNodeId, host.endNodeId, nodeId]), splitHosts, [])
  return { network, splitHosts }
}

export function finishTopology(base: RoadNetwork, planned: RoadNetwork, affected: Set<string>,
  splitHosts: Map<string, RoadSegment[]>, mergedNodeIds: string[]) {
  for (const piece of planned.segments.values()) {
    if (base.segments.has(piece.id)) continue
    if (polylineLength(piece.centerLine) < roadEditing.minSegmentLength - 1e-6) {
      throw new RoadDrawTopologyError('SPLIT_TOO_CLOSE', `新建或打断后的路段不能短于 ${roadEditing.minSegmentLength}m`)
    }
  }
  finalizeConnectivity(base, planned, mergedNodeIds, affected)
  // 首次落地和重做都使用同一份铺面，不依赖视口点击后的额外处理。
  for (const id of affected) {
    const node = planned.nodes.get(id)
    if (!node) continue
    const polygonVertices = recalculateBoundary(id, planned.nodes, planned.segments)
    const original = base.nodes.get(id)
    const candidate = { ...node, polygonVertices }
    const updated = original ? rebaseJunction(original, candidate, base.segments, planned.segments, splitHosts) : candidate
    checkRampFit(updated,planned.segments,undefined,planned.nodes)
    planned.nodes.set(id, updated)
  }
}

/** 同一宿主路段的多个落点一次切分，避免二次拆分导致弧长漂移 */
function applySegmentSplits(
  network: RoadNetwork,
  input: DrawRoadTopologyInput,
  affected: Set<string>,
  genId: () => string,
  splitHosts: Map<string, RoadSegment[]>,
): void {
  const placements = [input.startSplit, input.endSplit].filter(
    (placement): placement is SegmentSplitPlacement => placement !== undefined,
  )
  if (placements.length === 0) return

  const endpointNodes = new Map<string, RoadNode>([
    [input.startNode.id, input.startNode],
    [input.endNode.id, input.endNode],
  ])
  const byHost = groupByHost(placements)

  for (const [hostId, list] of byHost) {
    const host = network.segments.get(hostId)
    if (!host) throw new RoadDrawTopologyError('HOST_CHANGED', '该路段已变化，请重新选择')

    for (const placement of list) {
      const node = network.nodes.get(placement.nodeId) ?? endpointNodes.get(placement.nodeId)
      if (!node) throw new RoadDrawTopologyError('TOPOLOGY_INVALID', '道路拓扑生成失败，请重试')
      if (!sameElevation(node.elevation, elevationAtPoint(host, placement.point))) {
        throw new RoadDrawTopologyError('HOST_CHANGED', '落点与道路高程不同，请重新选择接入点')
      }
      network.nodes.set(node.id, node)
    }

    const split = splitSegmentAtPoints(
      host,
      list.map((placement) => ({
        point: { ...placement.point },
        nodeId: placement.nodeId,
        nodeOwnedByCaller: true,
        elevation: placement.elevation,
      })),
      network.nodes,
      genId,
    )
    if (split.segments.length !== list.length + 1 || split.appliedSplits.length !== list.length) {
      throw new RoadDrawTopologyError('SPLIT_TOO_CLOSE', shortPieceMessage())
    }

    affected.add(host.startNodeId)
    affected.add(host.endNodeId)
    for (const node of split.createdNodes) network.nodes.set(node.id, node)
    removeSegment(network, hostId)
    splitHosts.set(hostId, split.segments)
    for (const piece of split.segments) addSegment(network, piece)
    for (const applied of split.appliedSplits) affected.add(applied.nodeId)
  }
}

function groupByHost(placements: SegmentSplitPlacement[]): Map<string, SegmentSplitPlacement[]> {
  const byHost = new Map<string, SegmentSplitPlacement[]>()
  for (const placement of placements) {
    const list = byHost.get(placement.hostSegmentId) ?? []
    if (!list.some((item) => item.nodeId === placement.nodeId)) list.push(placement)
    byHost.set(placement.hostSegmentId, list)
  }
  return byHost
}

function applyHealResult(
  network: RoadNetwork,
  input: DrawRoadTopologyInput,
  heal: ReturnType<typeof healOnSegmentAdd>,
  affected: Set<string>,
): void {
  for (const halfEdgeId of heal.removedHalfEdgeIds) network.halfEdges.delete(halfEdgeId)
  for (const segmentId of heal.removedSegmentIds) {
    const segment = network.segments.get(segmentId)
    if (segment) {
      affected.add(segment.startNodeId)
      affected.add(segment.endNodeId)
    }
    removeSegment(network, segmentId)
  }

  for (const node of heal.newNodes) {
    if (!network.nodes.has(node.id)) network.nodes.set(node.id, node)
    affected.add(node.id)
  }
  if (input.newStartNode && !network.nodes.has(input.startNode.id)) {
    network.nodes.set(input.startNode.id, input.startNode)
  }
  if (input.newEndNode && !network.nodes.has(input.endNode.id)) {
    network.nodes.set(input.endNode.id, input.endNode)
  }

  if (heal.newSegments.length === 0) {
    throw new RoadDrawTopologyError('TOPOLOGY_INVALID', '道路拓扑生成失败，请重试')
  }
  for (const segment of heal.newSegments) {
    addSegment(network, segment)
    affected.add(segment.startNodeId)
    affected.add(segment.endNodeId)
  }
  for (const nodeId of heal.mergedNodeIds) affected.add(nodeId)
}

/** 由最终路段表重建节点连接；被并入且不再被引用的端点节点删除 */
function finalizeConnectivity(
  base: RoadNetwork,
  network: RoadNetwork,
  mergedNodeIds: string[],
  affected: Set<string>,
): void {
  const connected = new Map<string, string[]>()
  for (const segment of network.segments.values()) {
    addConnection(connected, segment.startNodeId, segment.id)
    addConnection(connected, segment.endNodeId, segment.id)
  }

  for (const nodeId of connected.keys()) {
    if (!network.nodes.has(nodeId)) {
      throw new RoadDrawTopologyError('TOPOLOGY_INVALID', '道路拓扑生成失败，请重试')
    }
  }
  for (const nodeId of mergedNodeIds) {
    if (connected.has(nodeId)) continue
    network.nodes.delete(nodeId)
    affected.delete(nodeId)
  }
  for (const [nodeId, node] of network.nodes) {
    const segmentIds = connected.get(nodeId) ?? []
    // 以最终路段表为准。横穿路口一次会新增两臂，旧路网中无关节点不影响本次规划。
    if (affected.has(nodeId) && segmentIds.length > roadEditing.maxJunctionArms &&
        segmentIds.length > (base.nodes.get(nodeId)?.connectedSegmentIds.length ?? 0)) {
      throw new RoadDrawTopologyError('JUNCTION_LIMIT', junctionLimitMessage())
    }
    // 旧工程可能单独修改过节点或路段的高程，不能沿用失配的端点接路。
    if (affected.has(nodeId)) {
      for (const id of segmentIds) {
        const seg = network.segments.get(id)!
        const z = seg.startNodeId === nodeId ? seg.elevation.startZ : seg.elevation.endZ
        if (!sameElevation(z, node.elevation)) {
          throw new RoadDrawTopologyError('TOPOLOGY_INVALID', '端点与节点高程不同，请调整高程后再接入')
        }
      }
    }
    if (!sameIds(node.connectedSegmentIds, segmentIds)) {
      network.nodes.set(nodeId, { ...node, connectedSegmentIds: segmentIds })
    }
  }
}

function addConnection(connected: Map<string, string[]>, nodeId: string, segmentId: string): void {
  const list = connected.get(nodeId) ?? []
  if (!list.includes(segmentId)) list.push(segmentId)
  connected.set(nodeId, list)
}

function sameIds(current: string[], next: string[]): boolean {
  return current.length === next.length && current.every((id, index) => id === next[index])
}

export function addSegment(network: RoadNetwork, segment: RoadSegment): void {
  network.segments.set(segment.id, segment)
  for (const lane of createLanesForSegment(segment)) network.lanes.set(lane.id, lane)
  for (const halfEdge of buildHalfEdgesForSegment(segment)) network.halfEdges.set(halfEdge.id, halfEdge)
}

/** 删除路段及其车道、箭头、半边（节点连接在 finalizeConnectivity 统一重建） */
export function removeSegment(network: RoadNetwork, segmentId: string): void {
  network.segments.delete(segmentId)
  for (const [laneId, lane] of Array.from(network.lanes)) {
    if (lane.segmentId !== segmentId) continue
    network.lanes.delete(laneId)
    for (const arrow of Array.from(network.laneArrows.values())) {
      if (arrow.laneId === laneId) network.laneArrows.delete(laneArrowKey(arrow))
    }
  }
  for (const [halfEdgeId, halfEdge] of Array.from(network.halfEdges)) {
    if (halfEdge.segmentId === segmentId) network.halfEdges.delete(halfEdgeId)
  }
}

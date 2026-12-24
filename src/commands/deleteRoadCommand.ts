import { rebaseJunction } from '@/services/junctionGeometry'
import type { ICommand } from '@/types/commands'
import type { RoadNetwork } from '@/types/road-network'
import type { Crosswalk, SegmentRules, TrafficLightController } from '@/types/traffic-rule'
import type { ODMatrix } from '@/types/simulation'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { useNodeAdjustmentStore } from '@/stores/nodeAdjustmentStore'
import { recalculateBoundary } from '@/services/topologyHealingService'
import { captureRoadNetwork } from './roadDrawTopology'

export interface DeleteTargets {
  segmentIds: string[]
  nodeIds: string[]
}

interface DeleteState {
  network: RoadNetwork
  rules: SegmentRules & { crosswalks: Crosswalk[] }
  od: ODMatrix
}

function capture(): DeleteState {
  const rules = useTrafficRuleStore()
  return {
    network: captureRoadNetwork(useRoadNetworkStore()),
    rules: { ...rules.captureSegmentRules(), crosswalks: [...rules.crosswalks.values()] },
    od: useSimulationStore().odMatrix,
  }
}

/** 只去掉因本次删除失去全部绿灯车道的相位，保留原有全红相位。 */
function pruneSignal(light: TrafficLightController, removed: Set<string>): TrafficLightController | null {
  const lost = new Set((light.sensors ?? []).filter(s => removed.has(s.laneId)).map(s => s.id))
  if (!lost.size && !light.steps.some(step => step.greenLanes.some(id => removed.has(id)))) return light
  const steps = light.steps.flatMap(step => {
    const greenLanes = step.greenLanes.filter(id => !removed.has(id))
    if (step.greenLanes.length && !greenLanes.length) return []
    return [{ ...step, greenLanes,
      sensorBindings: (step.sensorBindings ?? []).filter(b => !lost.has(b.sensorId)) }]
  })
  if (light.steps.length && !steps.length) return null
  const current = steps.findIndex(step => step.id === light.steps[light.currentStepIndex]?.id)
  return {
    ...light, steps,
    sensors: (light.sensors ?? []).filter(s => !lost.has(s.id)),
    currentStepIndex: Math.max(0, current),
    timeInCurrentStep: current < 0 ? 0 : light.timeInCurrentStep,
  }
}

/** 在副本上一次性规划，连接器两端同时删除也只计一次。 */
function plan(before: DeleteState, targets: DeleteTargets) {
  const network = captureRoadNetwork(before.network)
  const { nodes, segments, lanes, laneArrows, halfEdges } = network
  const deleted = new Set(targets.segmentIds)
  const directCount = deleted.size
  const explicit = new Set(targets.nodeIds)
  const affected = new Set(explicit)
  if (!deleted.size && !explicit.size) throw new Error('未选中路段或节点')
  for (const id of explicit) {
    const node = nodes.get(id)
    if (!node) throw new Error('目标节点不存在，请重新选择')
    for (const segmentId of node.connectedSegmentIds) {
      const segment = segments.get(segmentId)
      if (!segment || (segment.startNodeId !== id && segment.endNodeId !== id)) {
        throw new Error('节点连接表与路段不一致，已取消删除')
      }
      deleted.add(segmentId)
    }
  }
  for (const id of deleted) {
    const seg = segments.get(id)
    if (!seg) throw new Error('目标路段不存在，请重新选择')
    for (const endpoint of [seg.startNodeId, seg.endNodeId]) {
      if (!nodes.get(endpoint)?.connectedSegmentIds.includes(id)) throw new Error('路段端点连接不完整，已取消删除')
      affected.add(endpoint)
    }
    segments.delete(id)
  }

  const removedNodes = new Set<string>()
  for (const id of affected) {
    const node = nodes.get(id)!
    const connectedSegmentIds = node.connectedSegmentIds.filter(s => !deleted.has(s))
    if (!connectedSegmentIds.length) {
      removedNodes.add(id)
      nodes.delete(id)
    } else {
      const updated = { ...node, connectedSegmentIds }
      nodes.set(id, updated)
      updated.polygonVertices = recalculateBoundary(id, nodes, segments)
      nodes.set(id, rebaseJunction(node, updated, before.network.segments, segments))
    }
  }
  for (const seg of segments.values()) {
    if (removedNodes.has(seg.startNodeId) || removedNodes.has(seg.endNodeId)) {
      throw new Error('节点连接表与路段不一致，已取消删除')
    }
  }

  const removedLanes = new Set<string>()
  for (const [id, lane] of lanes) {
    if (!deleted.has(lane.segmentId)) continue
    removedLanes.add(id)
    lanes.delete(id)
  }
  for (const [key, arrow] of laneArrows) {
    if (removedLanes.has(arrow.laneId) || removedNodes.has(arrow.nodeId)) laneArrows.delete(key)
  }
  for (const [id, edge] of halfEdges) {
    if (deleted.has(edge.segmentId)) halfEdges.delete(id)
  }
  for (const [id, edge] of halfEdges) {
    if (edge.nextId && before.network.halfEdges.has(edge.nextId) && !halfEdges.has(edge.nextId)) {
      halfEdges.set(id, { ...edge, nextId: '' })
    }
  }

  const old = before.rules
  let changedLights = 0
  const trafficLights: TrafficLightController[] = []
  for (const light of old.trafficLights) {
    if (removedNodes.has(light.nodeId)) continue
    const next = pruneSignal(light, removedLanes)
    if (!next) {
      const node = nodes.get(light.nodeId)
      if (node?.controlMode === 'TRAFFIC_LIGHT') nodes.set(node.id, { ...node, controlMode: 'NONE' })
      continue
    }
    if (next !== light) changedLights++
    trafficLights.push(next)
  }
  const rules = {
    trafficLights,
    laneRestrictions: old.laneRestrictions.filter(r => !removedLanes.has(r.laneId)),
    laneConnectors: old.laneConnectors.filter(c => !removedLanes.has(c.fromLaneId) && !removedLanes.has(c.toLaneId)),
    turnRestrictions: old.turnRestrictions.filter(t =>
      !removedNodes.has(t.nodeId) && !deleted.has(t.fromSegmentId) && !deleted.has(t.toSegmentId)),
    crosswalks: old.crosswalks.filter(c => !removedNodes.has(c.nodeId)),
  }
  const pairs = before.od.pairs.filter(p => !removedNodes.has(p.fromNodeId) && !removedNodes.has(p.toNodeId))
  const od = pairs.length === before.od.pairs.length ? before.od : { pairs }
  const impact = {
    segments: deleted.size, nodes: removedNodes.size, lanes: removedLanes.size,
    segmentIds: [...deleted],
    connected: deleted.size - directCount,
    rebuilt: affected.size - removedNodes.size,
    restrictions: old.laneRestrictions.length - rules.laneRestrictions.length,
    connectors: old.laneConnectors.length - rules.laneConnectors.length,
    turns: old.turnRestrictions.length - rules.turnRestrictions.length,
    arrows: before.network.laneArrows.size - laneArrows.size,
    lights: old.trafficLights.length - trafficLights.length, changedLights,
    crosswalks: old.crosswalks.length - rules.crosswalks.length,
    pairs: before.od.pairs.length - pairs.length,
  }
  return { after: { network, rules, od }, affected, impact }
}

export type DeleteImpact = ReturnType<typeof plan>['impact']

function prepare(targets: DeleteTargets) {
  const before = capture()
  return {
    before, ...plan(before, targets),
    topologyVersion: useRoadNetworkStore().topologyVersion,
    ruleVersion: useTrafficRuleStore().ruleVersion,
  }
}

export class BatchDeleteCommand implements ICommand {
  readonly timestamp = Date.now()
  private readonly targets: DeleteTargets
  private pending?: ReturnType<typeof prepare>
  private undoState?: { before: DeleteState; affected: Set<string> }

  constructor(segmentIds: string[], nodeIds: string[] = []) {
    this.targets = { segmentIds: [...segmentIds], nodeIds: [...nodeIds] }
  }

  preview(): DeleteImpact {
    this.pending = prepare(this.targets)
    return this.pending.impact
  }

  execute(): void {
    const result = this.pending ?? prepare(this.targets)
    this.pending = undefined
    if (result.topologyVersion !== useRoadNetworkStore().topologyVersion ||
        result.ruleVersion !== useTrafficRuleStore().ruleVersion ||
        result.before.od !== useSimulationStore().odMatrix) {
      throw new Error('路网、交规或 OD 已变化，请重新确认删除范围')
    }
    this.undoState = { before: result.before, affected: result.affected }
    this.apply(result.after, result.affected)
  }

  undo(): void {
    if (!this.undoState) return
    this.apply(this.undoState.before, this.undoState.affected)
    this.undoState = undefined
  }

  private apply(state: DeleteState, affected: Set<string>): void {
    const road = useRoadNetworkStore()
    const sim = useSimulationStore()
    road.restoreNetwork(state.network)
    useTrafficRuleStore().restoreSegmentRules(state.rules)
    if (sim.odMatrix !== state.od) sim.setODMatrix(state.od)
    road.clearSelection()
    road.setHoveredSegment(null)
    useNodeAdjustmentStore().invalidateNodes(affected)
  }

  getDescription(): string {
    return '批量删除路段和节点'
  }
}

export class DeleteSegmentCommand extends BatchDeleteCommand {
  constructor(private segmentId: string) {
    super([segmentId])
  }

  getDescription(): string {
    return `删除路段 ${this.segmentId}`
  }
}

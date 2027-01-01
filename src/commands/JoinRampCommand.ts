import { roadEditing } from '@/services/roadEditing'
import type { ICommand } from '@/types/commands'
import type { RoadNetwork, RoadNode, RoadSegment } from '@/types/road-network'
import type { LaneConnector } from '@/types/traffic-rule'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useNodeAdjustmentStore } from '@/stores/nodeAdjustmentStore'
import { useSimulationStore } from '@/stores/simulationStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { isRampProfile } from '@/utils/roadProfiles'
import { distance, rampElevationMode } from '@/services/drawingInteractionService'
import { sameElevation } from '@/services/roadElevation'
import { checkRampFit, junctionLayout, junctionSurface, rebaseJunction } from '@/services/junctionGeometry'
import { reshapeWarning } from '@/services/topologyHealingService'
import { movedConnectors, reshapeSegment } from './adjustNodeCommand'
import { captureRoadNetwork } from './roadDrawTopology'

/** 只列出附近的独立路端。重开或移动节点时不推断用户是否想连接上下层。 */
export function rampJoinOptions(road: RoadNetwork, ramp: RoadSegment, endpoint?: string) {
  if (!isRampProfile(ramp.profile)) return []
  return [ramp.startNodeId, ramp.endNodeId].flatMap(id => {
    const source = road.nodes.get(id)
    if (!source || (endpoint && id !== endpoint) || source.connectedSegmentIds.length !== 1 ||
      source.connectedSegmentIds[0] !== ramp.id) return []
    const start = id === ramp.startNodeId
    const options = []
    for (const target of road.nodes.values()) {
      if (target.id === ramp.startNodeId || target.id === ramp.endNodeId || target.connectedSegmentIds.length !== 1) continue
      const gap = distance(source.position, target.position)
      if (gap > 20) continue
      const host = road.segments.get(target.connectedSegmentIds[0])
      if (!host || (target.id !== host.startNodeId && target.id !== host.endNodeId)) continue
      options.push({ source, target, host, start, gap })
    }
    return options.sort((a,b) => a.gap-b.gap)
  })
}

function checkReferences(source: RoadNode, road: RoadNetwork) {
  const rules = useTrafficRuleStore()
  const id = source.id
  if (source.controlMode !== 'NONE' || rules.legacyCrosswalks.has(id) ||
    [...rules.trafficLights.values(), ...rules.crosswalks.values(), ...rules.turnRestrictions.values(),
      ...road.laneArrows.values()].some(item => item.nodeId === id) ||
    useSimulationStore().odMatrix.pairs.some(p => p.fromNodeId === id || p.toNodeId === id)) {
    throw new Error('该匝道端点有交规或 OD 引用，请先调整引用再接合')
  }
}

export class JoinRampCommand implements ICommand {
  private readonly settings = roadEditing
  readonly timestamp = Date.now()
  private before?: { network: RoadNetwork; links: LaneConnector[] }

  constructor(private rampId: string, private sourceId: string, private targetId: string) {}

  execute() {
    const road = useRoadNetworkStore()
    const ramp = road.getSegment(this.rampId)
    const choice = ramp && rampJoinOptions(road,ramp,this.sourceId).find(o => o.target.id === this.targetId)
    if (!ramp || !choice) throw new Error('路端已变化，请重新选择')
    const { source, target, start, host } = choice
    const far = road.getNode(start ? ramp.endNodeId : ramp.startNodeId)
    if (!far || !far.connectedSegmentIds.includes(ramp.id) ||
      !sameElevation(far.elevation, start ? ramp.elevation.endZ : ramp.elevation.startZ) ||
      !sameElevation(target.elevation, target.id === host.startNodeId ? host.elevation.startZ : host.elevation.endZ)) {
      throw new Error('路端与路段高程不一致，请检查后再接合')
    }
    checkReferences(source,road)
    const network = captureRoadNetwork(road)
    const { nodes, segments, halfEdges } = network
    const next = start ? reshapeSegment(ramp,target,far) : reshapeSegment(ramp,far,target)
    const { mode, startZ, endZ } = next.elevation
    next.elevation.mode = rampElevationMode(mode,startZ,endZ,this.settings)
    segments.set(next.id,next)
    nodes.delete(source.id)
    nodes.set(target.id,{ ...target, connectedSegmentIds: [...target.connectedSegmentIds,ramp.id] })
    for (const [id,edge] of halfEdges) {
      if (edge.originNodeId === source.id) halfEdges.set(id,{ ...edge, originNodeId: target.id })
    }
    const warning = reshapeWarning(next,next.centerLine,segments,undefined,this.settings)
    if (warning) throw new Error(warning)
    for (const original of [target,far]) {
      const node = rebaseJunction(original,nodes.get(original.id)!,road.segments,segments)
      nodes.set(node.id,node)
      if (node.connectedSegmentIds.length < 2) continue
      const layout = junctionLayout(node,segments)
      if (!layout || !junctionSurface(node,layout)) throw new Error('接合处空间不足，请调整匝道弯度或延长路段')
      checkRampFit(node,segments,layout,nodes)
    }
    const links = movedConnectors(new Map([[next.id,next]]))
    const rules = useTrafficRuleStore()
    this.before = { network: captureRoadNetwork(road), links: links.map(l => rules.laneConnectors.get(l.id)!) }
    this.apply(network,links)
  }

  private apply(network: RoadNetwork, links: LaneConnector[]) {
    const road = useRoadNetworkStore()
    road.restoreNetwork(network)
    for (const link of links) useTrafficRuleStore().addLaneConnector(link)
    useNodeAdjustmentStore().invalidateNodes(new Set([this.sourceId,this.targetId]))
    if (road.selectedNodeIds.has(this.sourceId)) road.clearSelection()
  }

  undo() {
    if (this.before) this.apply(this.before.network,this.before.links)
    this.before = undefined
  }

  getDescription() { return '接合匝道端点' }
}

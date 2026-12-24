import type { ICommand } from '@/types/commands'
import type {
  CrossSectionProfile,
  ElevationProfile,
  Lane,
  LaneArrow,
  MeshData,
  RoadNetwork,
  RoadNode,
  RoadSegment,
} from '@/types/road-network'
import type { Crosswalk, LaneConnector, LaneRestriction, SignalStep, TrafficLightController, TurnRestriction } from '@/types/traffic-rule'

function turnRestrictionKey(tr: TurnRestriction): string {
  return `${tr.nodeId}:${tr.fromSegmentId}:${tr.toSegmentId}:${tr.restriction}`
}
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { captureRoadNetwork, planDrawRoadTopology, type SegmentSplitPlacement } from './roadDrawTopology'
import { planSectionRules } from './sectionRules'
import { migrateSplitRules } from './splitRoadRules'
import { recalculateBoundary, reshapeWarning } from '@/services/topologyHealingService'
import type { SegmentRules } from '@/types/traffic-rule'

export { RoadDrawTopologyError } from './roadDrawTopology'
export type { SegmentSplitPlacement } from './roadDrawTopology'

function cloneMeshData(meshData: MeshData | undefined): MeshData | undefined {
  if (!meshData) return undefined
  return {
    positions: meshData.positions.slice(),
    indices: meshData.indices.slice(),
    uvs: meshData.uvs.slice(),
    normals: meshData.normals.slice(),
  }
}

function cloneSegment(segment: RoadSegment): RoadSegment {
  return {
    ...segment,
    controlPoint: segment.controlPoint ? { ...segment.controlPoint } : undefined,
    centerLine: segment.centerLine.map((point) => ({ ...point })),
    profile: {
      ...segment.profile,
      lanes: segment.profile.lanes.map((lane) => ({ ...lane })),
      median: { ...segment.profile.median },
      sidewalk: { ...segment.profile.sidewalk },
    },
    elevation: { ...segment.elevation },
    meshData: cloneMeshData(segment.meshData),
  }
}

function cloneNode(node: RoadNode): RoadNode {
  return {
    ...node,
    position: { ...node.position },
    connectedSegmentIds: [...node.connectedSegmentIds],
    polygonVertices: node.polygonVertices.map((point) => ({ ...point })),
    tangentHandles: node.tangentHandles?.map((h) => ({
      ...h,
      direction: { ...h.direction },
    })),
  }
}

function generateId(): string {
  return Math.random().toString(36).slice(2, 11) + Date.now().toString(36)
}

interface DrawSnapshot {
  network: RoadNetwork
  rules?: SegmentRules
}

/** 画路、交叉打断和交规迁移共用一次历史记录。 */
export class DrawRoadCommand implements ICommand {
  readonly timestamp = Date.now()
  private readonly segmentId: string
  private snapshot: DrawSnapshot | null = null
  private result: DrawSnapshot | null = null
  private resolvedEndpoints: { start: string; end: string }
  private affectedNodeIds: string[] = []

  constructor(
    private segment: RoadSegment,
    private startNode: RoadNode,
    private endNode: RoadNode,
    private newStartNode: boolean,
    private newEndNode: boolean,
    private startSplit?: SegmentSplitPlacement,
    private endSplit?: SegmentSplitPlacement,
  ) {
    this.segmentId = segment.id
    this.resolvedEndpoints = { start: startNode.id, end: endNode.id }
  }

  execute(): void {
    const store = useRoadNetworkStore()
    const before: DrawSnapshot = { network: captureRoadNetwork(store) }
    if (!this.result) {
      const plan = planDrawRoadTopology(before.network, {
        segment: this.segment,
        startNode: this.startNode,
        endNode: this.endNode,
        newStartNode: this.newStartNode,
        newEndNode: this.newEndNode,
        startSplit: this.startSplit,
        endSplit: this.endSplit,
      }, generateId)
      if (plan.splitHosts.size) before.rules = useTrafficRuleStore().captureSegmentRules()
      const rules = before.rules && migrateSplitRules(before.network, plan, before.rules)
      this.result = { network: plan.network, rules }
      this.resolvedEndpoints = plan.resolvedEndpointNodeIds
      this.affectedNodeIds = plan.affectedNodeIds
    } else if (this.result.rules) {
      before.rules = useTrafficRuleStore().captureSegmentRules()
    }
    // 规划成功才允许回滚。重做使用同一组对象 ID，后续编辑命令才能找到目标。
    this.snapshot = before
    this.apply(this.result)
  }

  private apply(snapshot: DrawSnapshot): void {
    useRoadNetworkStore().restoreNetwork(snapshot.network)
    if (snapshot.rules) useTrafficRuleStore().restoreSegmentRules(snapshot.rules)
  }

  undo(): void {
    if (!this.snapshot) return
    this.apply(this.snapshot)
    this.snapshot = null
  }

  /** 愈合后实际生效的端点节点 id（重做/连续绘制时以它为准） */
  getResolvedEndpointNodeIds(): { start: string; end: string } {
    return { ...this.resolvedEndpoints }
  }

  /** 本次重建边界的节点。 */
  getAffectedNodeIds(): string[] {
    return [...this.affectedNodeIds]
  }

  getDescription(): string {
    return `Draw road segment ${this.segmentId}`
  }
}

/** @deprecated Use DrawRoadCommand instead */
export type AddSegmentCommand = DrawRoadCommand

export { BatchDeleteCommand, DeleteSegmentCommand } from './deleteRoadCommand'

interface SectionSnapshot {
  segment: RoadSegment
  lanes: Lane[]
  arrows: LaneArrow[]
  positions: { lanes: number[]; arrows: number[] }
  rules: SegmentRules
  boundaries: Map<string, RoadNode['polygonVertices']>
}

export class UpgradeSegmentCommand implements ICommand {
  readonly timestamp = Date.now()
  conflictMessage: string | null = null
  private before: SectionSnapshot | null = null

  constructor(
    protected segmentId: string,
    private profile: CrossSectionProfile,
    private meshData?: MeshData,
    private editingOriginal = false,
  ) {}

  execute(): void {
    const store = useRoadNetworkStore()
    const segment = store.getSegment(this.segmentId)
    if (!segment) throw new Error('无法升级断面：目标路段不存在')
    // 只记录目标断面的原位置。导入文件的车道顺序不一定等于断面索引顺序。
    const positions: SectionSnapshot['positions'] = { lanes: [], arrows: [] }
    const lanes = [...store.lanes.values()].filter((lane, i) => {
      if (lane.segmentId !== this.segmentId) return false
      positions.lanes.push(i)
      return true
    })
    const ids = new Set(lanes.map(l => l.id))
    const arrows = [...store.laneArrows.values()].filter((a, i) => {
      if (!ids.has(a.laneId)) return false
      positions.arrows.push(i)
      return true
    })
    const rules = useTrafficRuleStore().captureSegmentRules()
    const target = { ...segment, profile: this.profile, meshData: this.meshData }
    let plan
    try {
      const ordered = [...lanes].sort((a, b) => a.index - b.index)
      plan = planSectionRules(segment, target, ordered, arrows, rules, this.editingOriginal)
    } catch (err) {
      this.conflictMessage = err instanceof Error ? err.message : '无法迁移车道规则'
      throw err
    }

    const boundaries = new Map<string, RoadNode['polygonVertices']>()
    const updated = new Map<string, RoadNode['polygonVertices']>()
    if (segment.profile.totalWidth !== target.profile.totalWidth) {
      const segments = new Map(store.segments).set(target.id, target)
      for (const id of [segment.startNodeId, segment.endNodeId]) {
        const node = store.getNode(id)
        if (!node || node.connectedSegmentIds.length < 2) continue
        boundaries.set(id, node.polygonVertices)
        updated.set(id, recalculateBoundary(id, store.nodes, segments))
      }
    }
    // HistoryStack 会对失败命令调用 undo。完成全部检查才启用回滚。
    this.conflictMessage = null
    this.before = { segment, lanes, arrows, rules, boundaries, positions }
    this.apply({ segment: target, ...plan, boundaries: updated, positions })
  }

  private apply(state: SectionSnapshot): void {
    useRoadNetworkStore().replaceSegmentProfile(state.segment, state.lanes, state.arrows, state.boundaries, state.positions)
    useTrafficRuleStore().restoreSegmentRules(state.rules)
  }

  undo(): void {
    if (!this.before) return
    this.apply(this.before)
    this.before = null
  }

  getDescription(): string {
    return `Upgrade road segment ${this.segmentId}`
  }
}

export class CreateParallelSegmentCommand extends DrawRoadCommand {
  getDescription(): string {
    return 'Create parallel road segment'
  }
}

export class SetCrossSectionCommand extends UpgradeSegmentCommand {
  getDescription(): string {
    return `Set cross-section on segment ${this.segmentId}`
  }
}

export class UpdateSegmentCommand implements ICommand {
  readonly timestamp = Date.now()
  private beforeSegment: RoadSegment | null = null
  private boundaries = new Map<string, RoadNode['polygonVertices']>()

  constructor(
    private segmentId: string,
    private patch: Partial<RoadSegment>,
  ) {}

  execute(): void {
    const store = useRoadNetworkStore()
    const segment = store.getSegment(this.segmentId)
    if (!segment) throw new Error('无法更新路段：目标路段不存在')
    if (this.patch.centerLine) {
      const warning = reshapeWarning(segment, this.patch.centerLine, store.segments)
      if (warning) throw new Error(warning)
      for (const id of [segment.startNodeId, segment.endNodeId]) {
        const node = store.getNode(id)
        if (node) this.boundaries.set(id, node.polygonVertices)
      }
    }
    if (!this.beforeSegment) this.beforeSegment = cloneSegment(segment)
    store.updateSegment(this.segmentId, this.patch)
    for (const id of this.boundaries.keys()) {
      store.updateNodeBoundary(id, recalculateBoundary(id, store.nodes, store.segments))
    }
  }

  undo(): void {
    if (!this.beforeSegment) return
    const store = useRoadNetworkStore()
    store.updateSegment(this.segmentId, cloneSegment(this.beforeSegment))
    for (const [id, polygon] of this.boundaries) store.updateNodeBoundary(id, polygon)
    this.beforeSegment = null
    this.boundaries.clear()
  }

  getDescription(): string {
    return `Update road segment ${this.segmentId}`
  }
}

/** 先用整批候选高程检查相邻坡度与交叉，再一起写入。撤销只恢复涉及的高程和缓存。 */
class ElevationChange {
  private nodes = new Map<string, number>()
  private segments = new Map<string, Pick<RoadSegment, 'elevation' | 'meshData'>>()

  apply(heights: Map<string, number>, target?: { id: string; profile: ElevationProfile }): void {
    const store = useRoadNetworkStore()
    for (const [id, z] of heights) {
      if (!store.getNode(id) || !Number.isFinite(z)) throw new Error('无法设置高程：节点缺失或数值无效')
    }
    const candidates = new Map(store.segments)
    const changed: RoadSegment[] = []
    for (const seg of store.segments.values()) {
      if (seg.id !== target?.id && !heights.has(seg.startNodeId) && !heights.has(seg.endNodeId)) continue
      const elevation = {
        startZ: heights.get(seg.startNodeId) ?? seg.elevation.startZ,
        endZ: heights.get(seg.endNodeId) ?? seg.elevation.endZ,
        mode: seg.id === target?.id ? target.profile.mode : seg.elevation.mode,
      }
      const next = { ...seg, elevation, meshData: undefined }
      candidates.set(seg.id, next)
      changed.push(next)
    }
    for (const seg of changed) {
      const warning = reshapeWarning(seg, seg.centerLine, candidates)
      if (warning) throw new Error(`无法设置高程：路段 ${seg.id} ${warning}`)
    }
    for (const seg of changed) {
      const before = store.getSegment(seg.id)!
      this.segments.set(seg.id, { elevation: before.elevation, meshData: before.meshData })
      store.updateSegment(seg.id, { elevation: seg.elevation, meshData: undefined })
    }
    for (const [id, elevation] of heights) {
      this.nodes.set(id, store.getNode(id)!.elevation)
      store.updateNode(id, { elevation })
    }
  }

  undo(): void {
    const store = useRoadNetworkStore()
    for (const [id, patch] of this.segments) store.updateSegment(id, patch)
    for (const [id, elevation] of this.nodes) store.updateNode(id, { elevation })
    this.segments.clear()
    this.nodes.clear()
  }
}

export class SetElevationCommand implements ICommand {
  readonly timestamp = Date.now()
  private change = new ElevationChange()

  constructor(
    private segmentId: string,
    private newProfile: ElevationProfile,
  ) {}

  execute(): void {
    const segment = useRoadNetworkStore().getSegment(this.segmentId)
    if (!segment) throw new Error('无法设置高程：目标路段不存在')
    const heights = new Map<string, number>()
    if (this.newProfile.startZ !== segment.elevation.startZ) heights.set(segment.startNodeId, this.newProfile.startZ)
    if (this.newProfile.endZ !== segment.elevation.endZ) heights.set(segment.endNodeId, this.newProfile.endZ)
    this.change.apply(heights, { id: this.segmentId, profile: this.newProfile })
  }

  undo(): void {
    this.change.undo()
  }

  getDescription(): string {
    return `Set elevation on segment ${this.segmentId}`
  }
}

export class UpdateNodeCommand implements ICommand {
  private change = new ElevationChange()
  readonly timestamp = Date.now()
  private beforeNode: RoadNode | null = null

  constructor(
    private nodeId: string,
    private patch: Partial<RoadNode>,
  ) {}

  execute(): void {
    const store = useRoadNetworkStore()
    const node = store.getNode(this.nodeId)
    if (!node) throw new Error('无法更新节点：目标节点不存在')
    const { elevation, ...patch } = this.patch
    if (elevation !== undefined) this.change.apply(new Map([[this.nodeId, elevation]]))
    if (Object.keys(patch).length) {
      this.beforeNode = cloneNode(node)
      store.updateNode(this.nodeId, patch)
    }
  }

  undo(): void {
    this.change.undo()
    if (this.beforeNode) useRoadNetworkStore().updateNode(this.nodeId, cloneNode(this.beforeNode))
    this.beforeNode = null
  }

  getDescription(): string {
    return `Update road node ${this.nodeId}`
  }
}

function cloneLaneRestriction(restriction: LaneRestriction): LaneRestriction {
  return {
    ...restriction,
    allowedVehicleTypes: [...restriction.allowedVehicleTypes],
  }
}

function cloneLaneConnector(connector: LaneConnector): LaneConnector {
  return {
    ...connector,
    fromAnchor: { ...connector.fromAnchor },
    toAnchor: { ...connector.toAnchor },
  }
}

function cloneTrafficLight(light: TrafficLightController): TrafficLightController {
  return {
    ...light,
    steps: light.steps.map((step) => ({
      ...step,
      greenLanes: [...step.greenLanes],
      sensorBindings: step.sensorBindings.map((binding) => ({ ...binding })),
    })),
    sensors: light.sensors.map((sensor) => ({ ...sensor })),
  }
}

export class SetLaneRestrictionCommand implements ICommand {
  readonly timestamp = Date.now()
  private beforeRestriction: LaneRestriction | null | undefined

  constructor(private restriction: LaneRestriction) {}

  execute(): void {
    const rules = useTrafficRuleStore()
    if (this.beforeRestriction === undefined) {
      const existing = rules.laneRestrictions.get(this.restriction.laneId)
      this.beforeRestriction = existing ? cloneLaneRestriction(existing) : null
    }
    rules.setLaneRestriction(cloneLaneRestriction(this.restriction))
  }

  undo(): void {
    const rules = useTrafficRuleStore()
    if (this.beforeRestriction) {
      rules.setLaneRestriction(cloneLaneRestriction(this.beforeRestriction))
      return
    }
    rules.removeLaneRestriction(this.restriction.laneId)
  }

  getDescription(): string {
    return `Set lane restriction ${this.restriction.laneId}`
  }
}

export class SetLaneConnectorCommand implements ICommand {
  readonly timestamp = Date.now()
  private beforeConnector: LaneConnector | null | undefined
  private duplicateConnectorId: string | null = null

  constructor(private connector: LaneConnector) {}

  execute(): void {
    const rules = useTrafficRuleStore()
    const duplicate = Array.from(rules.laneConnectors.values()).find(
      (item) => item.fromLaneId === this.connector.fromLaneId && item.toLaneId === this.connector.toLaneId,
    )
    if (duplicate && duplicate.id !== this.connector.id) {
      this.duplicateConnectorId = duplicate.id
      return
    }
    if (this.beforeConnector === undefined) {
      const existing = rules.laneConnectors.get(this.connector.id)
      this.beforeConnector = existing ? cloneLaneConnector(existing) : null
    }
    rules.addLaneConnector(cloneLaneConnector(this.connector))
  }

  undo(): void {
    if (this.duplicateConnectorId) return
    const rules = useTrafficRuleStore()
    if (this.beforeConnector) {
      rules.addLaneConnector(cloneLaneConnector(this.beforeConnector))
      return
    }
    rules.removeLaneConnector(this.connector.id)
  }

  getDescription(): string {
    return `Set lane connector ${this.connector.fromLaneId} -> ${this.connector.toLaneId}`
  }
}

export class RemoveLaneConnectorCommand implements ICommand {
  readonly timestamp = Date.now()
  private beforeConnector: LaneConnector | null = null

  constructor(private connectorId: string) {}

  execute(): void {
    const rules = useTrafficRuleStore()
    const connector = rules.laneConnectors.get(this.connectorId)
    if (!connector) return
    if (!this.beforeConnector) this.beforeConnector = cloneLaneConnector(connector)
    rules.removeLaneConnector(this.connectorId)
  }

  undo(): void {
    if (!this.beforeConnector) return
    const rules = useTrafficRuleStore()
    rules.addLaneConnector(cloneLaneConnector(this.beforeConnector))
  }

  getDescription(): string {
    return `Remove lane connector ${this.connectorId}`
  }
}

function cloneLaneArrow(arrow: LaneArrow): LaneArrow {
  return { ...arrow, allowedDirections: [...arrow.allowedDirections] }
}

export class SetLaneArrowCommand implements ICommand {
  readonly timestamp = Date.now()
  private beforeArrow: LaneArrow | null | undefined

  constructor(private arrow: LaneArrow) {}

  execute(): void {
    const road = useRoadNetworkStore()
    if (this.beforeArrow === undefined) {
      const key = `${this.arrow.nodeId}:${this.arrow.laneId}`
      const existing = road.laneArrows.get(key)
      this.beforeArrow = existing ? cloneLaneArrow(existing) : null
    }
    road.setLaneArrow(cloneLaneArrow(this.arrow))
  }

  undo(): void {
    const road = useRoadNetworkStore()
    if (this.beforeArrow) {
      road.setLaneArrow(cloneLaneArrow(this.beforeArrow))
      return
    }
    road.removeLaneArrow(this.arrow.nodeId, this.arrow.laneId)
  }

  getDescription(): string {
    return `Set lane arrow ${this.arrow.laneId}@${this.arrow.nodeId}`
  }
}

export class UpdateTrafficLightCommand implements ICommand {
  readonly timestamp = Date.now()
  private beforeLight: TrafficLightController | null = null

  constructor(
    private lightId: string,
    private patch: Partial<TrafficLightController>,
  ) {}

  execute(): void {
    const rules = useTrafficRuleStore()
    const light = rules.trafficLights.get(this.lightId)
    if (!light) throw new Error('无法更新信号灯：目标控制器不存在')
    if (!this.beforeLight) this.beforeLight = cloneTrafficLight(light)
    rules.updateTrafficLight(this.lightId, this.patch)
  }

  undo(): void {
    if (!this.beforeLight) return
    const rules = useTrafficRuleStore()
    rules.addTrafficLight(cloneTrafficLight(this.beforeLight))
  }

  getDescription(): string {
    return `Update traffic light ${this.lightId}`
  }
}

export class AddSignalStepCommand implements ICommand {
  readonly timestamp = Date.now()
  private oldSteps: SignalStep[] | null = null

  constructor(
    private controllerId: string,
    private step: SignalStep,
  ) {}

  execute(): void {
    const rules = useTrafficRuleStore()
    const light = rules.trafficLights.get(this.controllerId)
    if (!light) throw new Error('无法添加步阶：目标控制器不存在')
    if (!this.oldSteps) this.oldSteps = light.steps.map((s) => ({ ...s, greenLanes: [...s.greenLanes], sensorBindings: s.sensorBindings.map((b) => ({ ...b })) }))
    rules.updateTrafficLight(this.controllerId, { steps: [...light.steps, { ...this.step, greenLanes: [...this.step.greenLanes], sensorBindings: this.step.sensorBindings.map((b) => ({ ...b })) }] })
  }

  undo(): void {
    if (!this.oldSteps) return
    const rules = useTrafficRuleStore()
    rules.updateTrafficLight(this.controllerId, { steps: this.oldSteps.map((s) => ({ ...s, greenLanes: [...s.greenLanes], sensorBindings: s.sensorBindings.map((b) => ({ ...b })) })) })
  }

  getDescription(): string {
    return `Add signal step to ${this.controllerId}`
  }
}

export class RemoveSignalStepCommand implements ICommand {
  readonly timestamp = Date.now()
  private oldSteps: SignalStep[] | null = null

  constructor(
    private controllerId: string,
    private stepId: string,
  ) {}

  execute(): void {
    const rules = useTrafficRuleStore()
    const light = rules.trafficLights.get(this.controllerId)
    if (!light) return
    if (!this.oldSteps) this.oldSteps = light.steps.map((s) => ({ ...s, greenLanes: [...s.greenLanes], sensorBindings: s.sensorBindings.map((b) => ({ ...b })) }))
    rules.updateTrafficLight(this.controllerId, { steps: light.steps.filter((s) => s.id !== this.stepId) })
  }

  undo(): void {
    if (!this.oldSteps) return
    const rules = useTrafficRuleStore()
    rules.updateTrafficLight(this.controllerId, { steps: this.oldSteps.map((s) => ({ ...s, greenLanes: [...s.greenLanes], sensorBindings: s.sensorBindings.map((b) => ({ ...b })) })) })
  }

  getDescription(): string {
    return `Remove signal step ${this.stepId} from ${this.controllerId}`
  }
}

export class SetTurnRestrictionCommand implements ICommand {
  readonly timestamp = Date.now()
  private key: string
  private beforeRestriction: TurnRestriction | null = null

  constructor(private restriction: TurnRestriction) {
    this.key = turnRestrictionKey(restriction)
  }

  execute(): void {
    const rules = useTrafficRuleStore()
    if (!this.beforeRestriction) {
      const existing = rules.turnRestrictions.get(this.key)
      this.beforeRestriction = existing ? { ...existing } : null
    }
    rules.addTurnRestriction({ ...this.restriction })
  }

  undo(): void {
    const rules = useTrafficRuleStore()
    if (this.beforeRestriction) {
      rules.addTurnRestriction({ ...this.beforeRestriction })
      return
    }
    rules.removeTurnRestriction(this.key)
  }

  getDescription(): string {
    return `Set turn restriction ${this.key}`
  }
}

export class AddTrafficLightCommand implements ICommand {
  readonly timestamp = Date.now()
  private beforeLight: TrafficLightController | null | undefined
  private beforeNode: RoadNode | null = null
  private beforeSelectedLightId: string | null = null

  constructor(private light: TrafficLightController) {}

  execute(): void {
    const road = useRoadNetworkStore()
    const rules = useTrafficRuleStore()
    const node = road.getNode(this.light.nodeId)
    if (!node) throw new Error('无法添加信号灯：目标节点不存在')
    if (!this.beforeNode) this.beforeNode = cloneNode(node)
    if (this.beforeLight === undefined) {
      const existing = rules.trafficLights.get(this.light.id)
      this.beforeLight = existing ? cloneTrafficLight(existing) : null
      this.beforeSelectedLightId = rules.selectedLightId
    }
    if (!this.beforeLight) {
      rules.addTrafficLight(cloneTrafficLight(this.light))
      road.updateNode(this.light.nodeId, { controlMode: 'TRAFFIC_LIGHT' })
    }
    rules.selectLight(this.light.id)
  }

  undo(): void {
    const road = useRoadNetworkStore()
    const rules = useTrafficRuleStore()
    if (this.beforeLight) {
      rules.addTrafficLight(cloneTrafficLight(this.beforeLight))
    } else {
      rules.removeTrafficLight(this.light.id)
    }
    if (this.beforeNode) road.updateNode(this.beforeNode.id, cloneNode(this.beforeNode))
    rules.selectLight(this.beforeSelectedLightId)
  }

  getDescription(): string {
    return `Add traffic light ${this.light.id}`
  }
}

export class MoveNodeCommand implements ICommand {
  readonly timestamp = Date.now()

  constructor(
    private nodeId: string,
    private fromPosition: { x: number; y: number; z: number },
    private toPosition: { x: number; y: number; z: number },
  ) {}

  execute(): void {
    const store = useRoadNetworkStore()
    store.updateNode(this.nodeId, { position: this.toPosition })
  }

  undo(): void {
    const store = useRoadNetworkStore()
    store.updateNode(this.nodeId, { position: this.fromPosition })
  }

  getDescription(): string {
    return `Move node ${this.nodeId}`
  }
}

export class MoveVertexCommand implements ICommand {
  readonly timestamp = Date.now()

  constructor(
    private nodeId: string,
    private vertexIndex: number,
    private fromPosition: { x: number; y: number },
    private toPosition: { x: number; y: number },
  ) {}

  execute(): void {
    const store = useRoadNetworkStore()
    const node = store.getNode(this.nodeId)
    if (!node) throw new Error('无法移动顶点：目标节点不存在')
    if (this.vertexIndex < 0 || this.vertexIndex >= node.polygonVertices.length) {
      throw new Error('无法移动顶点：顶点索引越界')
    }
    const updatedVertices = node.polygonVertices.map((v, i) =>
      i === this.vertexIndex ? { x: this.toPosition.x, y: this.toPosition.y } : { ...v },
    )
    store.updateNode(this.nodeId, { polygonVertices: updatedVertices })
  }

  undo(): void {
    const store = useRoadNetworkStore()
    const node = store.getNode(this.nodeId)
    if (!node) return
    if (this.vertexIndex < 0 || this.vertexIndex >= node.polygonVertices.length) {
      return
    }
    const updatedVertices = node.polygonVertices.map((v, i) =>
      i === this.vertexIndex ? { x: this.fromPosition.x, y: this.fromPosition.y } : { ...v },
    )
    store.updateNode(this.nodeId, { polygonVertices: updatedVertices })
  }

  getDescription(): string {
    return `Move polygon vertex ${this.vertexIndex} of node ${this.nodeId}`
  }
}

type NodeControlMode = RoadNode['controlMode']

export class SetNodeControlModeCommand implements ICommand {
  readonly timestamp = Date.now()
  private beforeMode: NodeControlMode | null = null
  private beforeLight: TrafficLightController | null = null
  private beforeSelectedLightId: string | null = null
  private createdLightId: string | null = null

  constructor(
    private nodeId: string,
    private newMode: NodeControlMode,
  ) {}

  execute(): void {
    const road = useRoadNetworkStore()
    const rules = useTrafficRuleStore()
    const node = road.getNode(this.nodeId)
    if (!node) throw new Error('无法切换控制模式：目标节点不存在')

    if (this.beforeMode === null) {
      this.beforeMode = node.controlMode
      this.beforeSelectedLightId = rules.selectedLightId
      const existingLight = Array.from(rules.trafficLights.values()).find((l) => l.nodeId === this.nodeId)
      this.beforeLight = existingLight ? cloneTrafficLight(existingLight) : null
    }

    road.updateNode(this.nodeId, { controlMode: this.newMode })

    if (this.newMode === 'TRAFFIC_LIGHT' && !this.beforeLight) {
      const lightId = `light:${this.nodeId}:${Date.now()}`
      const defaultLight: TrafficLightController = {
        id: lightId,
        nodeId: this.nodeId,
        strategy: 'FIXED',
        steps: [{
          id: `${lightId}:step:0`,
          greenLanes: [],
          minGreenTime: 10,
          maxGreenTime: 30,
          yellowTime: 3,
          allRedTime: 1,
          sensorBindings: [],
        }],
        sensors: [],
        currentStepIndex: 0,
        timeInCurrentStep: 0,
      }
      rules.addTrafficLight(cloneTrafficLight(defaultLight))
      rules.selectLight(lightId)
      this.createdLightId = lightId
    }

    if (this.newMode !== 'TRAFFIC_LIGHT' && this.beforeLight) {
      rules.removeTrafficLight(this.beforeLight.id)
      if (rules.selectedLightId === this.beforeLight.id) rules.selectLight(null)
    }
  }

  undo(): void {
    if (this.beforeMode === null) return
    const road = useRoadNetworkStore()
    const rules = useTrafficRuleStore()

    road.updateNode(this.nodeId, { controlMode: this.beforeMode })

    if (this.createdLightId && this.newMode === 'TRAFFIC_LIGHT') {
      rules.removeTrafficLight(this.createdLightId)
      if (rules.selectedLightId === this.createdLightId) rules.selectLight(null)
    }

    if (this.beforeLight) {
      rules.addTrafficLight(cloneTrafficLight(this.beforeLight))
    } else if (this.newMode !== 'TRAFFIC_LIGHT') {
      // no light to restore
    }

    rules.selectLight(this.beforeSelectedLightId)
  }

  getDescription(): string {
    return `Set node ${this.nodeId} control mode to ${this.newMode}`
  }
}

export class SetCrosswalkCommand implements ICommand {
  readonly timestamp = Date.now()
  private beforeCrosswalk: Crosswalk | null | undefined

  constructor(private crosswalk: Crosswalk) {}

  execute(): void {
    const rules = useTrafficRuleStore()
    if (this.beforeCrosswalk === undefined) {
      const existing = rules.crosswalks.get(this.crosswalk.id)
      this.beforeCrosswalk = existing ? { ...existing } : null
    }
    if (this.crosswalk.isActive) {
      rules.addCrosswalk({ ...this.crosswalk })
    } else {
      rules.removeCrosswalk(this.crosswalk.id)
    }
  }

  undo(): void {
    const rules = useTrafficRuleStore()
    if (this.beforeCrosswalk) {
      rules.addCrosswalk({ ...this.beforeCrosswalk })
      return
    }
    rules.removeCrosswalk(this.crosswalk.id)
  }

  getDescription(): string {
    return `Set crosswalk ${this.crosswalk.id} active=${this.crosswalk.isActive}`
  }
}

// ============================================================
// FR2.2 切线手柄方向命令
// ============================================================

import type { Point3D, TangentHandleData } from '@/types/road-network'
import { useNodeAdjustmentStore } from '@/stores/nodeAdjustmentStore'

export class SetTangentDirectionCommand implements ICommand {
  readonly timestamp = Date.now()

  private oldHandles: TangentHandleData[]

  constructor(
    private nodeId: string,
    private handleIndex: number,
    private newDirection: Point3D,
    private newLength: number,
  ) {
    // 保存旧值快照
    const adjStore = useNodeAdjustmentStore()
    const current = adjStore.getTangentHandles(nodeId)
    this.oldHandles = current.map((h) => ({ ...h, direction: { ...h.direction } }))
  }

  execute(): void {
    const adjStore = useNodeAdjustmentStore()
    adjStore.setTangentDirection(this.nodeId, this.handleIndex, this.newDirection, this.newLength)
    adjStore.commitTangentHandlesToNode(this.nodeId)
  }

  undo(): void {
    const adjStore = useNodeAdjustmentStore()
    // 恢复整个手柄数组的旧值
    const roadStore = useRoadNetworkStore()
    roadStore.updateNode(this.nodeId, {
      tangentHandles: this.oldHandles.map((h) => ({ ...h, direction: { ...h.direction } })),
    })
    // 同步更新缓存
    adjStore.initTangentHandles(this.nodeId)
  }

  getDescription(): string {
    return `Set tangent direction of handle ${this.handleIndex} on node ${this.nodeId}`
  }
}

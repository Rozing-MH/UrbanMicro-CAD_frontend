import { simulationDefaults } from '@/types/simulation'
import { checkRampFit, rebaseJunction } from '@/services/junctionGeometry'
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
import { sectionBoundary, recalculateBoundary, reshapeWarning } from '@/services/topologyHealingService'
import { roadEditing } from '@/services/roadEditing'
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
  boundaries: Map<string, RoadNode>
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

    const boundaries = new Map<string, RoadNode>()
    const updated = new Map<string, RoadNode>()
    if (segment.profile.totalWidth !== target.profile.totalWidth) {
      const segments = new Map(store.segments).set(target.id, target)
      for (const id of [segment.startNodeId, segment.endNodeId]) {
        const node = store.getNode(id)
        if (!node || node.connectedSegmentIds.length < 2) continue
        try {
          checkRampFit(node,segments,undefined,store.nodes)
        } catch (error) {
          this.conflictMessage=error instanceof Error ? error.message : '主路与匝道之间空间不足'
          throw error
        }
        boundaries.set(id, node)
        updated.set(id, sectionBoundary(node, store.nodes, store.segments, segments))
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
  private readonly settings = roadEditing
  readonly timestamp = Date.now()
  private beforeSegment: RoadSegment | null = null
  private boundaries = new Map<string, RoadNode>()

  constructor(
    private segmentId: string,
    private patch: Partial<RoadSegment>,
  ) {}

  execute(): void {
    const store = useRoadNetworkStore()
    const segment = store.getSegment(this.segmentId)
    if (!segment) throw new Error('无法更新路段：目标路段不存在')
    const changes = new Map<string, RoadNode>()
    if (this.patch.centerLine) {
      const segments = new Map(store.segments).set(segment.id, { ...segment, ...this.patch })
      const warning = reshapeWarning(segments.get(segment.id)!, this.patch.centerLine, store.segments, segment, this.settings)
      if (warning) throw new Error(warning)
      for (const id of [segment.startNodeId, segment.endNodeId]) {
        const node = store.getNode(id)
        if (!node) continue
        const polygonVertices = recalculateBoundary(id, store.nodes, segments)
        checkRampFit(node,segments,undefined,store.nodes)
        changes.set(id, rebaseJunction(node, { ...node, polygonVertices }, store.segments, segments))
        this.boundaries.set(id, node)
      }
    }
    if (!this.beforeSegment) this.beforeSegment = cloneSegment(segment)
    store.updateSegment(this.segmentId, this.patch)
    if (changes.size) store.applyNodeChanges({ nodes: changes, segments: new Map() })
  }

  undo(): void {
    if (!this.beforeSegment) return
    const store = useRoadNetworkStore()
    store.updateSegment(this.segmentId, cloneSegment(this.beforeSegment))
    if (this.boundaries.size) store.applyNodeChanges({ nodes: this.boundaries, segments: new Map() })
    this.beforeSegment = null
    this.boundaries.clear()
  }

  getDescription(): string {
    return `Update road segment ${this.segmentId}`
  }
}

/** 先用整批候选高程检查相邻坡度与交叉，再一起写入。撤销只恢复涉及的高程和缓存。 */
class ElevationChange {
  private readonly settings = roadEditing
  private nodes = new Map<string, RoadNode>()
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
      const warning = reshapeWarning(seg, seg.centerLine, candidates, store.getSegment(seg.id), this.settings)
      if (warning) throw new Error(`无法设置高程：路段 ${seg.id} ${warning}`)
    }
    for (const seg of changed) {
      const before = store.getSegment(seg.id)!
      this.segments.set(seg.id, { elevation: before.elevation, meshData: before.meshData })
      store.updateSegment(seg.id, { elevation: seg.elevation, meshData: undefined })
    }
    for (const [id, elevation] of heights) {
      const node = store.getNode(id)!
      this.nodes.set(id, node)
      const patch: Partial<RoadNode> = { elevation }
      if (node.tangentHandles) patch.tangentHandles = node.tangentHandles.map(h => ({ ...h, elevation }))
      store.updateNode(id, patch)
    }
  }

  undo(): void {
    const store = useRoadNetworkStore()
    for (const [id, patch] of this.segments) store.updateSegment(id, patch)
    if (this.nodes.size) store.applyNodeChanges({ nodes: this.nodes, segments: new Map() })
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
    ...(restriction.markingRanges && { markingRanges: restriction.markingRanges.map(r => ({...r})) }),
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

  constructor(private restriction: LaneRestriction | { laneId: string; reset: true }) {}

  execute(): void {
    const rules = useTrafficRuleStore()
    if (this.beforeRestriction === undefined) {
      const existing = rules.laneRestrictions.get(this.restriction.laneId)
      this.beforeRestriction = existing ? cloneLaneRestriction(existing) : null
    }
    if ('reset' in this.restriction) rules.removeLaneRestriction(this.restriction.laneId)
    else rules.setLaneRestriction(cloneLaneRestriction(this.restriction))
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
  private position = -1

  constructor(private connectorId: string) {}

  execute(): void {
    const rules = useTrafficRuleStore()
    const connector = rules.laneConnectors.get(this.connectorId)
    if (!connector) return
    if (!this.beforeConnector) {
      this.beforeConnector = cloneLaneConnector(connector)
      this.position = [...rules.laneConnectors.keys()].indexOf(this.connectorId)
    }
    rules.removeLaneConnector(this.connectorId)
  }

  undo(): void {
    if (!this.beforeConnector) return
    const rules = useTrafficRuleStore()
    rules.addLaneConnector(cloneLaneConnector(this.beforeConnector), this.position)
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
    if (this.arrow.isManualOverride && this.arrow.allowedDirections.length) {
      road.setLaneArrow(cloneLaneArrow(this.arrow))
    } else {
      road.removeLaneArrow(this.arrow.nodeId, this.arrow.laneId)
    }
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
  private before: TrafficLightController | null = null

  constructor(
    private controllerId: string,
    private stepId: string,
  ) {}

  execute(): void {
    const rules = useTrafficRuleStore()
    const light = rules.trafficLights.get(this.controllerId)
    if (!light) throw new Error('无法删除步阶：目标控制器不存在')
    const steps = light.steps.filter(s => s.id !== this.stepId)
    if (!steps.length) throw new Error('至少保留一个步阶')
    if (steps.length !== light.steps.length - 1) throw new Error('无法唯一确定要删除的步阶')
    this.before ??= cloneTrafficLight(light)
    const currentId = light.steps[light.currentStepIndex]?.id
    const current = steps.findIndex(step => step.id === currentId)
    rules.updateTrafficLight(this.controllerId, {
      steps, currentStepIndex: Math.max(0, current),
      timeInCurrentStep: current < 0 ? 0 : light.timeInCurrentStep,
    })
  }

  undo(): void {
    if (this.before) useTrafficRuleStore().updateTrafficLight(this.controllerId, cloneTrafficLight(this.before))
  }

  getDescription(): string {
    return `Remove signal step ${this.stepId} from ${this.controllerId}`
  }
}

export class SetTurnRestrictionCommand implements ICommand {
  readonly timestamp = Date.now()
  private key: string
  private before?: TurnRestriction[]

  constructor(private restriction: TurnRestriction) {
    this.key = turnRestrictionKey(restriction)
  }

  execute(): void {
    const rules = useTrafficRuleStore()
    const { nodeId, fromSegmentId, toSegmentId, restriction } = this.restriction
    this.before ??= [...rules.turnRestrictions.values()].filter(t =>
      t.nodeId === nodeId && t.fromSegmentId === fromSegmentId && t.toSegmentId === toSegmentId,
    ).map(t => ({ ...t }))
    for (const t of this.before) rules.removeTurnRestriction(turnRestrictionKey(t))
    if (restriction !== 'NONE') rules.addTurnRestriction({ ...this.restriction })
  }

  undo(): void {
    const rules = useTrafficRuleStore()
    rules.removeTurnRestriction(this.key)
    for (const t of this.before ?? []) rules.addTurnRestriction({ ...t })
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
    const existing = rules.trafficLights.get(this.light.id)
    if (existing && existing.nodeId !== node.id) throw new Error('信号灯 ID 已被其他节点使用')
    if ([...rules.trafficLights.values()].some(l => l.nodeId === node.id && l.id !== this.light.id)) {
      throw new Error('此节点已有信号灯')
    }
    if (!this.beforeNode) this.beforeNode = cloneNode(node)
    if (this.beforeLight === undefined) {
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
    if (this.beforeLight === undefined) return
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

export { MoveNodeCommand, AdjustNodeCommand } from './adjustNodeCommand'

type NodeControlMode = RoadNode['controlMode']

export class SetNodeControlModeCommand implements ICommand {
  readonly timestamp = Date.now()
  private beforeMode: NodeControlMode | null = null
  private beforeLightIndex = -1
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
      if (existingLight) this.beforeLightIndex = [...rules.trafficLights.keys()].indexOf(existingLight.id)
    }

    road.updateNode(this.nodeId, { controlMode: this.newMode })

    if (this.newMode === 'TRAFFIC_LIGHT' && !this.beforeLight) {
      const lightId = this.createdLightId ?? `light:${this.nodeId}:${Date.now()}`
      const defaultLight: TrafficLightController = {
        id: lightId,
        nodeId: this.nodeId,
        strategy: 'FIXED',
        steps: [{
          id: `${lightId}:step:0`,
          greenLanes: [],
          ...simulationDefaults().firstStep,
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
      rules.addTrafficLight(cloneTrafficLight(this.beforeLight),this.beforeLightIndex)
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
  private wasLegacy = false
  private beforeCrosswalk: Crosswalk | null | undefined

  constructor(private crosswalk: Crosswalk) {}

  execute(): void {
    const rules = useTrafficRuleStore()
    if (this.beforeCrosswalk === undefined) {
      this.wasLegacy = rules.legacyCrosswalks.has(this.crosswalk.nodeId)
      const existing = rules.crosswalks.get(this.crosswalk.id)
      this.beforeCrosswalk = existing ? { ...existing } : null
    }
    if (this.wasLegacy) rules.setLegacyCrosswalk(this.crosswalk.nodeId, false)
    if (this.crosswalk.isActive) {
      rules.addCrosswalk({ ...this.crosswalk })
    } else {
      rules.removeCrosswalk(this.crosswalk.id)
    }
  }

  undo(): void {
    const rules = useTrafficRuleStore()
    if (this.wasLegacy) rules.setLegacyCrosswalk(this.crosswalk.nodeId, true)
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

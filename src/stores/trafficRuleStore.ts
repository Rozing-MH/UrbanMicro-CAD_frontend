import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { crosswalkArms } from '@/services/crosswalks'
import { useSimulationStore } from './simulationStore'
import { defaultRestriction } from '@/services/laneRestrictions'
import { buildLaneMovements, connectorNode } from '@/services/laneMovements'
import { storeEventBus } from '@/stores/storeEventBus'
import type {
  TrafficLightController,
  LaneRestriction,
  LaneConnector,
  TurnRestriction,
  Crosswalk,
  RuleData,
  LegacyRuleData,
  TrafficRuleSetData,
  SegmentRules,
} from '@/types/traffic-rule'
import type { ODMatrix, VehicleMixConfig } from '@/types/simulation'
import { DEFAULT_VEHICLE_MIX } from '@/types/simulation'
import {
  normalizeTrafficLight as _normalizeTrafficLight,
  normalizeLaneRestriction as _normalizeLaneRestriction,
  serializeTrafficLight as _serializeTrafficLight,
  serializeLaneRestriction as _serializeLaneRestriction,
  isDocumentRuleData as _isDocumentRuleData,
} from '@/domain/scene-serializer'
// Lazy accessor — imported here but only called inside actions to avoid
// tight module-level coupling. Pinia factory functions are safe to import;
// they only create the store instance when invoked.
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'

export const useTrafficRuleStore = defineStore('trafficRule', () => {
  const trafficLights = ref<Map<string, TrafficLightController>>(new Map())
  const laneRestrictions = ref<Map<string, LaneRestriction>>(new Map())
  const laneConnectors = ref<Map<string, LaneConnector>>(new Map())
  const turnRestrictions = ref<Map<string, TurnRestriction>>(new Map())
  const crosswalks = ref<Map<string, Crosswalk>>(new Map())
  // 早期样例仅记录节点级开关，没有每个方位的人行横道。不要虚构方位或丢失该标记。
  const legacyCrosswalks = ref(new Set<string>())
  const crossings = computed(() => {
    const road = useRoadNetworkStore()
    const byNode = new Map<string, Map<string, Crosswalk>>()
    for (const cw of crosswalks.value.values()) {
      const node = road.nodes.get(cw.nodeId)
      if (!node || !cw.isActive) continue
      const arm = crosswalkArms(node, road.segments).get(cw.position)
      if (!arm) continue
      const group = byNode.get(node.id) ?? new Map<string, Crosswalk>()
      group.set(arm.id, cw)
      byNode.set(node.id, group)
    }
    return byNode
  })

  function setLegacyCrosswalk(nodeId: string, enabled: boolean) {
    if (enabled) legacyCrosswalks.value.add(nodeId)
    else legacyCrosswalks.value.delete(nodeId)
    ruleVersion.value++
    emitRuleChanged('crosswalk', nodeId)
  }

  function rememberCrosswalkFlags(sets: TrafficRuleSetData[]) {
    legacyCrosswalks.value = new Set(sets.filter(set => set.crosswalkEnabled && !set.crosswalks?.length).map(set => set.nodeId))
  }
  const ruleVersion = ref(1)
  const movements = computed(() => buildLaneMovements(
    useRoadNetworkStore(), laneConnectors.value, turnRestrictions.value,
    {autoConnect:true, trafficLights:new Set([...trafficLights.value.values()].map(l=>l.nodeId))},
  ))

  const selectedLightId = ref<string | null>(null)

  function turnRestrictionKey(tr: TurnRestriction): string {
    return `${tr.nodeId}:${tr.fromSegmentId}:${tr.toSegmentId}:${tr.restriction}`
  }

  // 以下函数已提取至 domain/scene-serializer，此处委托调用
  function isDocumentRuleData(data: RuleData | LegacyRuleData): data is RuleData {
    return _isDocumentRuleData(data)
  }

  function normalizeTrafficLight(light: TrafficLightController): TrafficLightController {
    return _normalizeTrafficLight(light)
  }

  function serializeTrafficLight(light: TrafficLightController): TrafficLightController {
    return _serializeTrafficLight(light)
  }

  function normalizeLaneRestriction(restriction: LaneRestriction): LaneRestriction {
    return _normalizeLaneRestriction(restriction)
  }

  function serializeLaneRestriction(restriction: LaneRestriction): LaneRestriction {
    return _serializeLaneRestriction(restriction)
  }

  function connectorNodeId(connector: LaneConnector): string | null {
    const road = useRoadNetworkStore()
    const nodeId = connectorNode(road, connector)
    if (nodeId) return nodeId
    const from = road.lanes.get(connector.fromLaneId)
    const to = road.lanes.get(connector.toLaneId)
    const a = from && road.segments.get(from.segmentId)
    const b = to && road.segments.get(to.segmentId)
    if (!a) return null
    if (!b) return a.startNodeId
    // 旧数据若没有唯一公共节点，仍保留原分组以便校验和修正。
    return [a.startNodeId, a.endNodeId].find(id => id === b.startNodeId || id === b.endNodeId)
      ?? a.startNodeId
  }

  function collectNodeIds(): Set<string> {
    const road = useRoadNetworkStore()
    const nodeIds = new Set<string>()
    for (const node of road.nodes.values()) {
      if (legacyCrosswalks.value.has(node.id) || node.controlMode === 'YIELD' || node.controlMode === 'ROUNDABOUT') {
        nodeIds.add(node.id)
      }
    }
    for (const light of trafficLights.value.values()) nodeIds.add(light.nodeId)
    for (const tr of turnRestrictions.value.values()) nodeIds.add(tr.nodeId)
    for (const crosswalk of crosswalks.value.values()) nodeIds.add(crosswalk.nodeId)
    for (const arrow of road.laneArrows.values()) nodeIds.add(arrow.nodeId)
    for (const connector of laneConnectors.value.values()) {
      const nodeId = connectorNodeId(connector)
      if (nodeId) nodeIds.add(nodeId)
    }
    return nodeIds
  }

  function addTrafficLight(light: TrafficLightController, index = -1): void {
    const restored = normalizeTrafficLight(light)
    // 按原位置撤销删除，避免其他路口在快照和仿真输入中换序。
    if (index>=0 && index<trafficLights.value.size && !trafficLights.value.has(light.id)) {
      const entries = [...trafficLights.value]
      entries.splice(index,0,[light.id,restored])
      trafficLights.value = new Map(entries)
    } else {
      trafficLights.value.set(light.id,restored)
    }
    ruleVersion.value++
    emitRuleChanged('traffic-light', light.id)
  }

  function updateTrafficLight(id: string, patch: Partial<TrafficLightController>): void {
    const existing = trafficLights.value.get(id)
    if (!existing) return
    trafficLights.value.set(id, normalizeTrafficLight({ ...existing, ...patch }))
    ruleVersion.value++
    emitRuleChanged('traffic-light', id)
  }

  function removeTrafficLight(id: string): void {
    trafficLights.value.delete(id)
    ruleVersion.value++
    emitRuleChanged('traffic-light', id)
  }

  function setLaneRestriction(r: LaneRestriction): void {
    laneRestrictions.value.set(r.laneId, normalizeLaneRestriction(r))
    ruleVersion.value++
    emitRuleChanged('lane-restriction', r.laneId)
  }

  function removeLaneRestriction(laneId: string): void {
    laneRestrictions.value.delete(laneId)
    ruleVersion.value++
    emitRuleChanged('lane-restriction', laneId)
  }

  function addLaneConnector(c: LaneConnector, position = -1): void {
    // 撤销删除时恢复原顺序，自动箭头、候选路线及序列化均按连接器顺序遍历。
    if (position >= 0 && position < laneConnectors.value.size && !laneConnectors.value.has(c.id)) {
      const entries = [...laneConnectors.value]
      entries.splice(position,0,[c.id,c])
      laneConnectors.value = new Map(entries)
    } else {
      laneConnectors.value.set(c.id, c)
    }
    ruleVersion.value++
    emitRuleChanged('lane-connector', c.id)
  }

  function removeLaneConnector(id: string): void {
    laneConnectors.value.delete(id)
    ruleVersion.value++
    emitRuleChanged('lane-connector', id)
  }

  function addTurnRestriction(tr: TurnRestriction): void {
    turnRestrictions.value.set(turnRestrictionKey(tr), tr)
    ruleVersion.value++
    emitRuleChanged('turn-restriction', tr.nodeId)
  }

  function removeTurnRestriction(id: string): void {
    turnRestrictions.value.delete(id)
    ruleVersion.value++
    emitRuleChanged('turn-restriction', id)
  }

  function addCrosswalk(cw: Crosswalk): void {
    crosswalks.value.set(cw.id, cw)
    ruleVersion.value++
    emitRuleChanged('crosswalk', cw.id)
  }

  function removeCrosswalk(id: string): void {
    crosswalks.value.delete(id)
    ruleVersion.value++
    emitRuleChanged('crosswalk', id)
  }

  function emitRuleChanged(ruleType: string, entityId: string): void {
    storeEventBus.emit('traffic-rule:rule-changed', { ruleType, entityId })
  }

  function selectLight(id: string | null): void {
    selectedLightId.value = id
  }

  function getConnectorsFrom(laneId: string): LaneConnector[] {
    const result: LaneConnector[] = []
    for (const c of laneConnectors.value.values()) {
      if (c.fromLaneId === laneId) result.push(c)
    }
    return result
  }

  function serialize(
    odMatrix: ODMatrix = { pairs: [] },
    vehicleMix: VehicleMixConfig = DEFAULT_VEHICLE_MIX,
    includeDefaults = false,
  ): RuleData {
    const road = useRoadNetworkStore()
    const nodeIds = collectNodeIds()
    if (includeDefaults) for (const id of movements.value.inferred.keys()) nodeIds.add(id)
    const byNode = new Map<string, LaneRestriction[]>()
    const speedLimit = includeDefaults ? useSimulationStore().runtime.speedLimit : undefined
    const source = includeDefaults ? road.lanes.keys() : laneRestrictions.value.keys()
    for (const laneId of source) {
      const lane = road.lanes.get(laneId)
      if (!lane) continue
      const segment = road.getSegment(lane.segmentId)
      if (!segment) continue
      const rule = laneRestrictions.value.get(lane.id)
      const id = segment.startNodeId
      nodeIds.add(id)
      const list = byNode.get(id) ?? []
      list.push(rule ?? defaultRestriction(lane, segment.profile, speedLimit))
      byNode.set(id, list)
    }

    const ruleSets: TrafficRuleSetData[] = Array.from(nodeIds).map((nodeId) => {
      const nodeTrafficLights = Array.from(trafficLights.value.values()).filter((light) => light.nodeId === nodeId)
      const nodeCrosswalks = Array.from(crosswalks.value.values()).filter((crosswalk) => crosswalk.nodeId === nodeId)
      const nodeLaneRestrictions = byNode.get(nodeId) ?? []
      const nodeConnectors = Array.from(laneConnectors.value.values()).filter(
        (connector) => connectorNodeId(connector) === nodeId,
      )
      return {
        nodeId,
        nodeControlMode: nodeTrafficLights.length > 0 ? 'TRAFFIC_LIGHT' : road.getNode(nodeId)?.controlMode ?? 'NONE',
        crosswalkEnabled: nodeCrosswalks.length ? nodeCrosswalks.some(c => c.isActive) : legacyCrosswalks.value.has(nodeId),
        turnRestrictions: Array.from(turnRestrictions.value.values()).filter((tr) => tr.nodeId === nodeId),
        laneArrows: Array.from(road.laneArrows.values()).filter((arrow) => arrow.nodeId === nodeId),
        laneConnectors: nodeConnectors,
        trafficLight: nodeTrafficLights[0] ? serializeTrafficLight(nodeTrafficLights[0]) : null,
        laneRestrictions: nodeLaneRestrictions.map((restriction) => ({
          laneId: restriction.laneId,
          restriction: serializeLaneRestriction(restriction),
        })),
        crosswalks: nodeCrosswalks,
      }
    })

    return {
      ruleSets,
      odConfig: {
        pairs: odMatrix.pairs,
        vehicleMix,
      },
    }
  }

  // 项目保留原始配置，仿真只接收通过进出口、禁转与箭头检查的连接器。
  function simulationInput(od: ODMatrix, mix: VehicleMixConfig) {
    const topology = useRoadNetworkStore().serialize()
    const rules = serialize(od, mix, true)
    const { arrows, allowed, inferred } = movements.value
    topology.laneArrows = arrows
    for (const set of rules.ruleSets) {
      // 删除或移动路臂后保留工程中的方位记录，未能唯一定位的横道不参与仿真。
      if (set.crosswalks?.length) {
        set.crosswalks = [...(crossings.value.get(set.nodeId)?.values() ?? [])]
        set.crosswalkEnabled = set.crosswalks.length > 0
      }
      set.laneConnectors = set.laneConnectors.concat(inferred.get(set.nodeId) ?? []).filter(c => allowed.has(c.id))
      set.laneArrows = arrows.filter(a => a.nodeId === set.nodeId)
    }
    return { topology, rules }
  }

  function deserialize(data: RuleData | LegacyRuleData): void {
    const road = useRoadNetworkStore()
    if (isDocumentRuleData(data)) {
      rememberCrosswalkFlags(data.ruleSets)
      const flattenedLaneRestrictions = data.ruleSets.flatMap((set) =>
        set.laneRestrictions.map((item) => normalizeLaneRestriction({ ...item.restriction, laneId: item.laneId })),
      )
      const flattenedConnectors = data.ruleSets.flatMap((set) => set.laneConnectors)
      const flattenedLights = data.ruleSets.flatMap((set) => (set.trafficLight ? [normalizeTrafficLight(set.trafficLight)] : []))
      const flattenedTurnRestrictions = data.ruleSets.flatMap((set) => set.turnRestrictions)
      const flattenedLaneArrows = data.ruleSets.flatMap((set) => set.laneArrows)
      const flattenedCrosswalks = data.ruleSets.flatMap((set) => set.crosswalks ?? [])

      laneRestrictions.value = new Map(flattenedLaneRestrictions.map((r) => [r.laneId, r]))
      laneConnectors.value = new Map(flattenedConnectors.map((c) => [c.id, c]))
      trafficLights.value = new Map(flattenedLights.map((l) => [l.id, l]))
      turnRestrictions.value = new Map(flattenedTurnRestrictions.map((t) => [turnRestrictionKey(t), t]))
      for (const arrow of flattenedLaneArrows) {
        road.setLaneArrow({ ...arrow, isManualOverride: arrow.isManualOverride ?? true })
      }
      crosswalks.value = new Map(flattenedCrosswalks.map((cw) => [cw.id, cw]))
      ruleVersion.value++
      return
    }

    legacyCrosswalks.value.clear()
    laneRestrictions.value = new Map(data.laneRestrictions.map((r) => [r.laneId, normalizeLaneRestriction(r)]))
    laneConnectors.value = new Map(data.laneConnectors.map((c) => [c.id, c]))
    trafficLights.value = new Map(data.trafficLights.map((l) => [l.id, normalizeTrafficLight(l)]))
    turnRestrictions.value = new Map(data.turnRestrictions.map((t) => [turnRestrictionKey(t), t]))
    crosswalks.value = new Map(data.crosswalks.map((cw) => [cw.id, cw]))
    ruleVersion.value = data.version ?? ruleVersion.value + 1
  }

  /** 接收 SceneSerializer 预处理的规则数据，无需跨 Store 依赖 */
  function restoreRules(ruleSets: TrafficRuleSetData[]): void {
    rememberCrosswalkFlags(ruleSets)
    const flatRestrictions = ruleSets.flatMap((set) =>
      set.laneRestrictions.map((item) =>
        normalizeLaneRestriction({ ...item.restriction, laneId: item.laneId }),
      ),
    )
    const flatConnectors = ruleSets.flatMap((set) => set.laneConnectors)
    const flatLights = ruleSets.flatMap((set) =>
      set.trafficLight ? [normalizeTrafficLight(set.trafficLight)] : [],
    )
    const flatTurnRestrictions = ruleSets.flatMap((set) => set.turnRestrictions)
    const flatCrosswalks = ruleSets.flatMap((set) => set.crosswalks ?? [])

    laneRestrictions.value = new Map(flatRestrictions.map((r) => [r.laneId, r]))
    laneConnectors.value = new Map(flatConnectors.map((c) => [c.id, c]))
    trafficLights.value = new Map(flatLights.map((l) => [l.id, l]))
    turnRestrictions.value = new Map(flatTurnRestrictions.map((t) => [turnRestrictionKey(t), t]))
    crosswalks.value = new Map(flatCrosswalks.map((cw) => [cw.id, cw]))
    ruleVersion.value++
  }

  function captureSegmentRules(): SegmentRules {
    return {
      laneRestrictions: [...laneRestrictions.value.values()],
      laneConnectors: [...laneConnectors.value.values()],
      turnRestrictions: [...turnRestrictions.value.values()],
      trafficLights: [...trafficLights.value.values()],
    }
  }

  function restoreSegmentRules(data: SegmentRules & { crosswalks?: Crosswalk[] }): void {
    laneRestrictions.value = new Map(data.laneRestrictions.map(r => [r.laneId, r]))
    laneConnectors.value = new Map(data.laneConnectors.map(c => [c.id, c]))
    turnRestrictions.value = new Map(data.turnRestrictions.map(t => [turnRestrictionKey(t), t]))
    trafficLights.value = new Map(data.trafficLights.map(l => [l.id, l]))
    if (data.crosswalks) crosswalks.value = new Map(data.crosswalks.map(c => [c.id, c]))
    if (selectedLightId.value && !trafficLights.value.has(selectedLightId.value)) selectedLightId.value = null
    ruleVersion.value++
  }

  function clear(): void {
    legacyCrosswalks.value.clear()
    trafficLights.value.clear()
    laneRestrictions.value.clear()
    laneConnectors.value.clear()
    turnRestrictions.value.clear()
    crosswalks.value.clear()
    selectedLightId.value = null
    ruleVersion.value = 1
  }

  return {
    trafficLights, laneRestrictions, laneConnectors, turnRestrictions, crosswalks,
    ruleVersion, selectedLightId,
    addTrafficLight, updateTrafficLight, removeTrafficLight,
    setLaneRestriction, removeLaneRestriction,
    addLaneConnector, removeLaneConnector,
    addTurnRestriction, removeTurnRestriction,
    addCrosswalk, removeCrosswalk, crossings, legacyCrosswalks, setLegacyCrosswalk,
    selectLight, getConnectorsFrom,
    movements, simulationInput, serialize, deserialize, restoreRules, captureSegmentRules, restoreSegmentRules, clear,
  }
})

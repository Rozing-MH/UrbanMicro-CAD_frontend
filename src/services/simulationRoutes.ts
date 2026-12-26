import type { TopologyData } from '@/types/road-network'
import type { LaneConnector, LaneRestriction, RuleData } from '@/types/traffic-rule'
import type { DepartureFailure, RouteWaypoint, VehicleType } from '@/types/simulation'
import { buildLaneMovements, laneArrowKey } from './laneMovements'
import { connectorGuide, lanePort } from './connectorGuide'
import { junctionLayout } from './junctionGeometry'
import { crosswalkArms, stopEdges } from './crosswalks'
import { laneLayout } from '@/utils/roadProfiles'

export interface DirectedLane {
  id: string
  physicalId: string
  bufferIndex: number
  reverse: boolean
  length: number
  width: number
  startNodeId: string
  endNodeId: string
  leftLaneId: string | null
  rightLaneId: string | null
  exits: Map<string, LaneConnector>
  startCut: number
  endCut: number
  stopOffset: number
}

type Departure = RouteWaypoint[] | DepartureFailure

/** 有向键仅用于线程内部。BOTH 两个方向共享工程 ID 和帧索引，分别维护前车、出口和进度。 */
export function buildRoutes(topology: TopologyData, rules: RuleData) {
  const nodes = new Map(topology.nodes.map(n => [n.id, n]))
  const segments = new Map(topology.segments.map(s => [s.id, s]))
  const physical = new Map(topology.lanes.map(l => [l.id, l]))
  const byLane = new Map(rules.ruleSets.flatMap(s => s.laneRestrictions.map(r => [r.laneId, r.restriction] as const)))
  const arrows = rules.ruleSets.flatMap(s => s.laneArrows.map(a => ({ ...a, isManualOverride: a.isManualOverride ?? true })))
  const links = rules.ruleSets.flatMap(s => s.laneConnectors)
  const bans = rules.ruleSets.flatMap(s => s.turnRestrictions)
  const { junctions } = buildLaneMovements({
    nodes, segments, lanes: physical,
    laneArrows: new Map([...arrows, ...topology.laneArrows].map(a => [laneArrowKey(a), a])),
  }, new Map(links.map(c => [c.id, c])), new Map(bans.map((r, i) => [String(i), r])))

  const lanes = new Map<string, DirectedLane>()
  const starts = new Map<string, DirectedLane[]>()
  const restrictions = new Map<string, LaneRestriction>()
  const adjacent = new Map<string, string>()
  const sections = new Map(topology.segments.map(s => [s.id, laneLayout(s.profile)]))
  const cuts = new Map(topology.nodes.map(n => [n.id,junctionLayout(n,segments)]))
  const crossings = new Map<string,Set<string>>()
  for (const set of rules.ruleSets) {
    const node = nodes.get(set.nodeId)
    if (!node || !set.crosswalks?.length) continue
    const arms = crosswalkArms(node,segments)
    const ids = new Set<string>()
    for (const cw of set.crosswalks) {
      const arm = arms.get(cw.position)
      if (cw.isActive && arm) ids.add(arm.id)
    }
    crossings.set(node.id,ids)
  }
  const guides = new Map<string,ReturnType<typeof connectorGuide>>()
  function port(lane: DirectedLane, atStart: boolean) {
    const p = physical.get(lane.physicalId)!
    const arm = cuts.get(atStart ? lane.startNodeId : lane.endNodeId)?.arms.find(a => a.id === p.segmentId)
    if (!arm) return
    const seg = segments.get(p.segmentId)!
    const reach = arm.start ? arm.section.arc : seg.length-arm.section.arc
    const offset = sections.get(seg.id)!.centers[p.index]
    return { reach, ...lanePort(arm.section,offset,arm.start) }
  }
  const sideKey = (segment: string, index: number, reverse: boolean) => JSON.stringify([segment, index, reverse])
  topology.lanes.forEach((lane, bufferIndex) => {
    const seg = segments.get(lane.segmentId)
    if (!seg || !nodes.has(seg.startNodeId) || !nodes.has(seg.endNodeId) || !(seg.length > 0)) return
    for (const reverse of [false, true]) {
      if (lane.direction !== 'BOTH' && reverse !== (lane.direction === 'BACKWARD')) continue
      const id = JSON.stringify([lane.id, reverse])
      const directed: DirectedLane = {
        id, physicalId: lane.id, bufferIndex, reverse, length: seg.length, width: lane.width,
        startNodeId: reverse ? seg.endNodeId : seg.startNodeId,
        endNodeId: reverse ? seg.startNodeId : seg.endNodeId,
        leftLaneId: null, rightLaneId: null, exits: new Map(),
        startCut:0, endCut:0, stopOffset:0,
      }
      directed.startCut = port(directed,true)?.reach ?? 0
      directed.endCut = port(directed,false)?.reach ?? 0
      const crossing = crossings.get(directed.endNodeId)?.has(seg.id) ?? false
      const edges = stopEdges(seg.length-directed.startCut-directed.endCut,crossing)
      directed.stopOffset = directed.endCut + (edges?.far ?? 0)
      lanes.set(id, directed)
      adjacent.set(sideKey(seg.id, lane.index, reverse), id)
      const list = starts.get(directed.startNodeId) ?? []
      list.push(directed)
      starts.set(directed.startNodeId, list)
      const restriction = byLane.get(lane.id)
      if (restriction) restrictions.set(id, restriction)
    }
  })
  for (const lane of lanes.values()) {
    const { segmentId, index } = physical.get(lane.physicalId)!
    const side = lane.reverse ? -1 : 1
    function neighbour(i: number) {
      const id = adjacent.get(sideKey(segmentId, i, lane.reverse))
      if (!id || sections.get(segmentId)!.medianIndex === Math.max(i, index)) return null
      // T02 标线归断面序号较小的车道，两侧车辆都不能穿越这条实线。
      const boundary = restrictions.get(i < index ? id : lane.id)
      if (boundary?.markingType?.includes('SOLID')) return null
      if (!boundary && physical.get(lanes.get(id)!.physicalId)!.direction !== physical.get(lane.physicalId)!.direction) return null
      return id
    }
    const rule = restrictions.get(lane.id)
    lane.leftLaneId = rule?.allowLeftChange === false ? null : neighbour(index - side)
    lane.rightLaneId = rule?.allowRightChange === false ? null : neighbour(index + side)
    const row = junctions.get(lane.endNodeId)?.incoming.get(lane.physicalId)
    for (const { link, banned, excluded } of row?.movements ?? []) {
      if (banned || excluded) continue
      const target = starts.get(lane.endNodeId)?.find(l => l.physicalId === link.toLaneId)
      if (!target) continue
      lane.exits.set(target.id, link)
      const from = port(lane,false), to = port(target,true)
      if (from && to) guides.set(link.id,connectorGuide(nodes.get(lane.endNodeId)!,from,to))
    }
  }

  function allows(id: string, type: VehicleType): boolean {
    const rule = restrictions.get(id)
    if (!rule) {
      const lane = physical.get(lanes.get(id)!.physicalId)!
      return lane.type === 'CAR' || lane.type === type
    }
    if (rule.isBusOnly) return type === 'BUS'
    return !rule.allowedVehicleTypes.length || rule.allowedVehicleTypes.includes(type)
  }

  // 按整条路线长度做 A*，包含入口和最后一段。只沿 T01 允许出口扩展。
  function shortest(start: DirectedLane, to: string, type?: VehicleType) {
    const destination = nodes.get(to)!.position
    const queue = new Map<string, number>([[start.id, start.length]])
    const cost = new Map<string, number>([[start.id, start.length]])
    const previous = new Map<string, string>()
    while (queue.size) {
      let id = '', best = Infinity
      for (const [key, f] of queue) {
        if (f < best) { id = key; best = f }
      }
      queue.delete(id)
      const lane = lanes.get(id)!
      if (lane.endNodeId === to) {
        const path: RouteWaypoint[] = []
        let current: string | undefined = id
        while (current) {
          const parent: string | undefined = previous.get(current)
          path.push({ laneId: current, connectorId: parent && lanes.get(parent)!.exits.get(current)!.id })
          current = parent
        }
        return { length: cost.get(id)!, path: path.reverse() }
      }
      for (const next of lane.exits.keys()) {
        if (type && !allows(next, type)) continue
        const target = lanes.get(next)!
        const g = cost.get(id)! + target.length
        if (g >= (cost.get(next) ?? Infinity)) continue
        const end = nodes.get(target.endNodeId)!.position
        cost.set(next, g)
        previous.set(next, id)
        queue.set(next, g + Math.hypot(destination.x - end.x, destination.y - end.y))
      }
    }
  }

  // 只缓存显式 OD。入口占用随帧变化，保留各入口最短路供当次选择。
  const cache = new Map<string, RouteWaypoint[][] | DepartureFailure>()
  function candidates(from: string, to: string, type: VehicleType) {
    const entries = starts.get(from) ?? []
    if (!entries.length) return 'NO_OUTLET'
    const routes = entries.filter(l => allows(l.id, type))
      .map(l => shortest(l, to, type)).filter(r => r !== undefined)
    if (!routes.length) return entries.some(l => shortest(l, to)) ? 'RESTRICTED' : 'NO_ROUTE'
    return routes.sort((a, b) => a.length - b.length).map(r => r.path)
  }

  function plan(
    from: string, to: string | undefined, type: VehicleType,
    clear: (id: string, path?: RouteWaypoint[]) => boolean, random: () => number,
  ): Departure {
    if (to !== undefined) {
      if (from === to || !nodes.has(from) || !nodes.has(to)) return 'INVALID_OD'
      const key = JSON.stringify([from, to, type])
      let options = cache.get(key)
      if (!options) {
        options = candidates(from, to, type)
        cache.set(key, options)
      }
      if (typeof options === 'string') return options
      return options.find(route => clear(route[0].laneId,route)) ?? 'BLOCKED'
    }

    // 默认流量从每个有出向车道的节点抽样，随机选择合法入口、出口或在当前端点结束。
    const entries = (starts.get(from) ?? []).filter(l => allows(l.id, type))
    if (!entries.length) return 'RESTRICTED'
    const free = entries.filter(l => clear(l.id))
    if (!free.length) return 'BLOCKED'
    let lane = free[Math.floor(random() * free.length)]
    const path: RouteWaypoint[] = [{ laneId: lane.id }]
    const visited = new Set([from])
    while (true) {
      visited.add(lane.endNodeId)
      const exits = [...lane.exits.keys()].filter(id => allows(id, type) && !visited.has(lanes.get(id)!.endNodeId))
      const next = exits[Math.floor(random() * (exits.length + 1))]
      if (!next) return clear(path[0].laneId,path) ? path : 'BLOCKED'
      path.push({ laneId: next, connectorId: lane.exits.get(next)!.id })
      lane = lanes.get(next)!
    }
  }

  const lengths = new Map([...lanes.values()].map(l => [l.physicalId, l.length]))
  function fromLane(id: string, destination: string, type: VehicleType) {
    if (!nodes.has(destination) || !lanes.has(id) || !allows(id, type)) return
    return shortest(lanes.get(id)!, destination, type)?.path
  }

  return { lanes, starts, restrictions, lengths, allows, plan, fromLane, guides }
}

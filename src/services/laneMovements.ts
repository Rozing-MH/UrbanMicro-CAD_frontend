import type { Lane, LaneArrow, RoadNetwork, RoadSegment, TurnDirection } from '@/types/road-network'
import type { LaneConnector, TurnRestriction } from '@/types/traffic-rule'
import { automaticLaneLinks } from './automaticLaneLinks'

export function laneArrowKey(arrow: Pick<LaneArrow, 'nodeId' | 'laneId'>): string {
  return `${arrow.nodeId}:${arrow.laneId}`
}

type Network = Pick<RoadNetwork, 'nodes' | 'segments' | 'lanes' | 'laneArrows'>
type Ban = Exclude<TurnRestriction['restriction'], 'NONE'>

export const turnBan: Record<TurnDirection, Ban> = {
  LEFT: 'NO_LEFT', STRAIGHT: 'NO_STRAIGHT', RIGHT: 'NO_RIGHT', U_TURN: 'NO_UTURN',
}

export const turnLabel: Record<TurnDirection, string> = {
  LEFT: '左转', STRAIGHT: '直行', RIGHT: '右转', U_TURN: '掉头',
}

export function laneEnds(lane: Lane, segment: RoadSegment, incoming: boolean): string[] {
  const { startNodeId, endNodeId } = segment
  if (lane.direction === 'BOTH') return [startNodeId, endNodeId]
  return [(lane.direction === 'FORWARD') === incoming ? endNodeId : startNodeId]
}

// 连接器没有独立的 nodeId。按行车方向确定唯一公共端，避免掉头分到路段另一端。
export function connectorNode(road: Pick<Network, 'lanes' | 'segments'>, link: LaneConnector) {
  const from = road.lanes.get(link.fromLaneId)
  const to = road.lanes.get(link.toLaneId)
  const a = from && road.segments.get(from.segmentId)
  const b = to && road.segments.get(to.segmentId)
  if (!from || !to || !a || !b || from.id === to.id) return
  const exits = laneEnds(to, b, false)
  const nodes = laneEnds(from, a, true).filter(id => exits.includes(id))
  if (nodes.length === 1) return nodes[0]
}

export function outward(segment: RoadSegment, nodeId: string) {
  const points = segment.centerLine
  const start = segment.startNodeId === nodeId
  const p = points[start ? 0 : points.length - 1]
  for (let i = 1; i < points.length; i++) {
    const q = points[start ? i : points.length - 1 - i]
    if (Math.hypot(q.x - p.x, q.y - p.y) > 1e-6) return Math.atan2(q.y - p.y, q.x - p.x)
  }
  return 0
}

// 俯视图 +y 朝下，正角为右转。取路口端切向，不能用弯道首尾连线。
export function turnAt(nodeId: string, from: RoadSegment, to: RoadSegment): TurnDirection {
  if (from.id === to.id) return 'U_TURN'
  const angle = outward(to, nodeId) - outward(from, nodeId) - Math.PI
  const delta = Math.atan2(Math.sin(angle), Math.cos(angle))
  if (Math.abs(delta) <= Math.PI / 4) return 'STRAIGHT'
  return delta > 0 ? 'RIGHT' : 'LEFT'
}

export interface Movement {
  link: LaneConnector
  automatic: boolean
  direction: TurnDirection
  banned: boolean
  excluded: boolean
}

export interface Approach {
  lane: Lane
  nodeId: string
  manual: boolean
  directions: TurnDirection[]
  movements: Movement[]
  exits: string[]
}

export interface Junction {
  incoming: Map<string, Approach>
  outgoing: Map<string, Lane>
}

/** 保留配置供纠错和重放，出口只取有效连接器、禁转和手动箭头的交集。 */
export function buildLaneMovements(road: Network, links: Map<string, LaneConnector>, bans: Map<string, TurnRestriction>,
  options?: { autoConnect: true; trafficLights: ReadonlySet<string> }) {
  const junctions = new Map<string, Junction>()
  for (const node of road.nodes.values()) {
    if (node.connectedSegmentIds.length >= 2) {
      junctions.set(node.id, { incoming: new Map(), outgoing: new Map() })
    }
  }
  for (const lane of road.lanes.values()) {
    const segment = road.segments.get(lane.segmentId)
    if (!segment) continue
    for (const nodeId of laneEnds(lane, segment, false)) junctions.get(nodeId)?.outgoing.set(lane.id, lane)
    for (const nodeId of laneEnds(lane, segment, true)) {
      const junction = junctions.get(nodeId)
      if (!junction) continue
      const arrow = road.laneArrows.get(laneArrowKey({ nodeId, laneId: lane.id }))
      // 早期“删除箭头”写入空数组，按恢复自动处理。
      const manual = !!arrow && arrow.isManualOverride !== false && arrow.allowedDirections.length > 0
      junction.incoming.set(lane.id, {
        lane, nodeId, manual, directions: manual ? [...arrow.allowedDirections] : [], movements: [], exits: [],
      })
    }
  }
  const prohibited = new Set<string>()
  for (const ban of bans.values()) {
    if (ban.restriction !== 'NONE') prohibited.add(JSON.stringify([ban.nodeId, ban.fromSegmentId, ban.toSegmentId]))
  }
  const allowed = new Set<string>()
  const invalid = new Set<string>()
  function add(link: LaneConnector, automatic: boolean) {
    const nodeId = connectorNode(road, link)
    const junction = nodeId && junctions.get(nodeId)
    const row = junction && junction.incoming.get(link.fromLaneId)
    const to = junction && junction.outgoing.get(link.toLaneId)
    if (!row || !to) {
      invalid.add(link.id)
      return
    }
    const a = road.segments.get(row.lane.segmentId)!
    const b = road.segments.get(to.segmentId)!
    const direction = turnAt(row.nodeId, a, b)
    const banned = prohibited.has(JSON.stringify([row.nodeId, a.id, b.id]))
    const excluded = row.manual && !row.directions.includes(direction)
    if (automatic && (banned || excluded)) return
    row.movements.push({ link, direction, banned, excluded, automatic })
    if (banned || excluded) return
    allowed.add(link.id)
    if (!row.exits.includes(to.id)) row.exits.push(to.id)
    if (!row.manual && !row.directions.includes(direction)) row.directions.push(direction)
  }
  for (const link of links.values()) add(link,false)
  // 编辑端与规则检查各派生一次。Worker 消费已经过滤好的结果，不重新补回被排除的连接。
  const inferred = new Map<string,LaneConnector[]>()
  if (options?.autoConnect) for (const [id,junction] of junctions) {
    if (options.trafficLights.has(id)) continue
    const defaults = automaticLaneLinks(road.nodes.get(id)!,road.segments,junction,outward)
    for (const link of defaults) add(link,true)
    const effective = defaults.filter(link=>allowed.has(link.id))
    if (effective.length) inferred.set(id,effective)
  }
  const arrows: LaneArrow[] = []
  for (const [nodeId, junction] of junctions) {
    for (const row of junction.incoming.values()) {
      if (row.directions.length) arrows.push({
        nodeId, laneId: row.lane.id, allowedDirections: row.directions, isManualOverride: row.manual,
      })
    }
  }
  return { junctions, arrows, invalid, allowed, inferred }
}

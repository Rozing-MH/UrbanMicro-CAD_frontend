import { sliceRanges } from '@/services/dividerRanges'
import type { RoadNetwork, RoadSegment } from '@/types/road-network'
import type { SegmentRules } from '@/types/traffic-rule'
import { laneArrowKey } from '@/utils/roadGeometry'
import { RoadDrawTopologyError, type DrawRoadTopologyResult } from './roadDrawTopology'

/** 只写尚未提交的路网副本。路段规则沿线继承，路口规则留在原节点。 */
export function migrateSplitRules(
  before: RoadNetwork,
  { network, splitHosts }: Pick<DrawRoadTopologyResult, 'network' | 'splitHosts'>,
  rules: SegmentRules,
): SegmentRules {
  function conflict(kind: string, id: string): never {
    throw new RoadDrawTopologyError('TOPOLOGY_INVALID', '无法确定' + kind + ' ' + id + ' 的归属，请先检查交规')
  }

  const laneChildren = new Map<string, string[]>()
  for (const lane of before.lanes.values()) {
    const pieces = splitHosts.get(lane.segmentId)
    if (!pieces) continue
    const ids = pieces.map(piece => {
      const child = network.lanes.get(`${piece.id}:lane:${lane.index}`)
      if (!child || child.direction !== lane.direction || child.type !== lane.type) {
        return conflict('车道', lane.id)
      }
      return child.id
    })
    laneChildren.set(lane.id, ids)
  }

  function touches(segment: RoadSegment, nodeId: string): boolean {
    return segment.startNodeId === nodeId || segment.endNodeId === nodeId
  }

  function segmentAt(segmentId: string, nodeId: string): string {
    const children = splitHosts.get(segmentId)
    if (!children) return segmentId
    const matches = children.filter(piece => touches(piece, nodeId))
    if (matches.length !== 1) return conflict('路口规则', nodeId)
    return matches[0].id
  }

  function laneAt(laneId: string, nodeId: string): string {
    const children = laneChildren.get(laneId)
    if (!children) return laneId
    const matches = children.filter(id => {
      const segmentId = network.lanes.get(id)!.segmentId
      return touches(network.segments.get(segmentId)!, nodeId)
    })
    if (matches.length !== 1) return conflict('车道规则', laneId)
    return matches[0]
  }

  for (const arrow of before.laneArrows.values()) {
    if (!laneChildren.has(arrow.laneId)) continue
    const migrated = { ...arrow, laneId: laneAt(arrow.laneId, arrow.nodeId) }
    network.laneArrows.set(laneArrowKey(migrated), migrated)
  }

  return {
    laneRestrictions: rules.laneRestrictions.flatMap(rule => {
      const children = laneChildren.get(rule.laneId)
      if (!children) return [rule]
      const lengths = children.map(id=>network.segments.get(network.lanes.get(id)!.segmentId)!.length)
      const total = lengths.reduce((a,b)=>a+b,0)
      let cursor = 0
      return children.map((laneId,i) => {
        const child = {...rule, laneId, allowedVehicleTypes: [...rule.allowedVehicleTypes]}
        const start = cursor / total
        cursor += lengths[i]
        if (rule.markingRanges) {
          child.markingRanges = sliceRanges(rule.markingRanges,start,cursor/total)
          if (!child.markingRanges.length) delete child.markingRanges
        }
        return child
      })
    }),
    laneConnectors: rules.laneConnectors.map(connector => {
      const { fromLaneId, toLaneId } = connector
      if (!laneChildren.has(fromLaneId) && !laneChildren.has(toLaneId)) return connector
      const from = before.lanes.get(fromLaneId)
      const to = before.lanes.get(toLaneId)
      const a = from && before.segments.get(from.segmentId)
      const b = to && before.segments.get(to.segmentId)
      if (!a || !b) return conflict('连接器', connector.id)
      const shared = [a.startNodeId, a.endNodeId].filter(id => touches(b, id))
      if (shared.length !== 1) return conflict('连接器', connector.id)
      return { ...connector, fromLaneId: laneAt(fromLaneId, shared[0]), toLaneId: laneAt(toLaneId, shared[0]) }
    }),
    turnRestrictions: rules.turnRestrictions.map(rule => ({
      ...rule,
      fromSegmentId: segmentAt(rule.fromSegmentId, rule.nodeId),
      toSegmentId: segmentAt(rule.toSegmentId, rule.nodeId),
    })),
    trafficLights: rules.trafficLights.map(light => ({
      ...light,
      steps: light.steps.map(step => ({
        ...step, greenLanes: step.greenLanes.map(id => laneAt(id, light.nodeId)),
      })),
      sensors: (light.sensors ?? []).map(sensor => ({
        ...sensor, laneId: laneAt(sensor.laneId, light.nodeId),
      })),
    })),
  }
}

import { HOURLY_FACTOR, type LaneMetricSnapshot } from '@/types/simulation'
import { delayToLOS, type SegmentMetric, type EvaluationResult } from '@/types/evaluation'
import type { Lane, RoadNode } from '@/types/road-network'

type Collection<T> = Map<string, T> | T[]
export interface BridgeContext {
  lanes: Collection<Lane>
  nodes: Collection<RoadNode>
}

export interface EvaluationBridgeResult {
  segmentMetrics: Array<{ id: string; metric: SegmentMetric }>
  intersectionResults: Array<{ id: string; result: EvaluationResult }>
}

function indexLanes(lanes: Collection<Lane>) {
  return new Map(Array.from(lanes.values(), lane => [lane.id, lane.segmentId]))
}

/** 空间均速按车秒加权，延误按本窗通过信控口的车次加权。两者都不能用窗末存量代替。 */
export function aggregateLaneToSegment(
  laneMetrics: LaneMetricSnapshot[], lanes: Collection<Lane>,
): EvaluationBridgeResult['segmentMetrics'] {
  const segments = indexLanes(lanes)
  const groups = new Map<string, {
    lanes: number; ratioSum: number; peak: number
    seconds: number; distance: number; density: number; volume: number; loss: number; count: number
  }>()
  for (const lane of laneMetrics) {
    const id = segments.get(lane.laneId)
    if (!id) continue
    let group = groups.get(id)
    if (!group) {
      group = { lanes: 0, ratioSum: 0, peak: 0, seconds: 0, distance: 0, density: 0, volume: 0, loss: 0, count: 0 }
      groups.set(id, group)
    }
    // 每条物理车道容量相同，BOTH 只有一行。保留零流量车道和超饱和值。
    group.lanes++
    group.ratioSum += lane.congestionRatio
    group.peak = Math.max(group.peak, lane.congestionRatio)
    group.seconds += lane.vehicleSeconds
    group.distance += (lane.avgSpeed ?? 0) * lane.vehicleSeconds
    group.density += lane.density
    group.volume += lane.throughput
    for (const approach of lane.approaches) {
      group.loss += approach.delaySeconds
      group.count += approach.count
    }
  }

  return Array.from(groups, ([id,g]) => {
    const delay = g.count ? g.loss/g.count : null
    return { id, metric: {
      segmentId: id,
      avgSpeed: g.seconds ? g.distance/g.seconds : null,
      density: g.density,
      volume: g.volume,
      volumeCapacity: g.ratioSum/g.lanes,
      peakLaneRatio: g.peak,
      delay,
      los: delay === null ? null : delayToLOS(delay),
      updatedAt: Date.now(),
    } }
  })
}

type Totals = { count: number; loss: number }

/** Worker 已按实际行驶方向和运行中的信号控制器区分进口，不能按线段绘制方向推断。 */
export function aggregateLaneToIntersection(
  laneMetrics: LaneMetricSnapshot[], nodes: Collection<RoadNode>, lanes: Collection<Lane>,
): EvaluationBridgeResult['intersectionResults'] {
  const segments = indexLanes(lanes)
  const groups = new Map<string, Totals & { queue: number; approaches: Map<string, Totals> }>()
  for (const lane of laneMetrics) {
    const segment = segments.get(lane.laneId)
    if (!segment) continue
    for (const { nodeId, count, delaySeconds, queueLength } of lane.approaches) {
      let group = groups.get(nodeId)
      if (!group) {
        group = { queue: 0, count: 0, loss: 0, approaches: new Map() }
        groups.set(nodeId, group)
      }
      group.queue += queueLength
      if (!count) continue
      group.count += count
      group.loss += delaySeconds
      const arm = group.approaches.get(segment) ?? { count: 0, loss: 0 }
      arm.count += count
      arm.loss += delaySeconds
      group.approaches.set(segment, arm)
    }
  }

  const results: EvaluationBridgeResult['intersectionResults'] = []
  for (const { id, connectedSegmentIds } of nodes.values()) {
    const g = groups.get(id)
    if (!g?.count || connectedSegmentIds.length < 2) continue
    const averageDelay = g.loss/g.count
    results.push({ id, result: {
      nodeId: id,
      sampleCount: g.count,
      averageDelay,
      grade: delayToLOS(averageDelay),
      throughput: g.count * HOURLY_FACTOR,
      queueLength: g.queue,
      approachDelays: Array.from(g.approaches, ([fromSegmentId, arm]) =>
        ({ fromSegmentId, delay: arm.loss/arm.count })),
      updatedAt: Date.now(),
    } })
  }
  return results
}

export function computeEvaluation(laneMetrics: LaneMetricSnapshot[], ctx: BridgeContext): EvaluationBridgeResult {
  return {
    segmentMetrics: aggregateLaneToSegment(laneMetrics, ctx.lanes),
    intersectionResults: aggregateLaneToIntersection(laneMetrics, ctx.nodes, ctx.lanes),
  }
}

import { createPinia, setActivePinia } from 'pinia'
import { useEvaluationStore } from '@/stores/evaluationStore'
import { describe, it, expect } from 'vitest'
import { aggregateLaneToSegment, aggregateLaneToIntersection, computeEvaluation } from '@/services/evaluationBridge'
import type { BridgeContext } from '@/services/evaluationBridge'
import type { LaneMetricSnapshot } from '@/types/simulation'
import type { Lane, RoadNode } from '@/types/road-network'

// ============================================================
// Test Data Helpers
// ============================================================

function makeLane(id: string, segmentId: string, direction: Lane['direction'] = 'FORWARD'): Lane {
  return { id, segmentId, index: 0, direction, type: 'CAR', width: 3.5 }
}

function makeNode(id: string, connectedSegmentIds: string[]): RoadNode {
  return {
    id, position: { x: 0, y: 0 }, elevation: 0,
    controlMode: connectedSegmentIds.length >= 2 ? 'TRAFFIC_LIGHT' : 'NONE',
    connectedSegmentIds, polygonVertices: [],
  }
}

function makeLaneMetric(laneId: string, vehicleCount: number, avgSpeed: number, avgDelay: number, throughput = 100, currentQueueLen = 0): LaneMetricSnapshot {
  return {
    laneId, vehicleCount, avgSpeed, avgDelay, throughput, windowEnd: 5,
    pcuPerHour: throughput, vehicleSeconds: vehicleCount * 5, density: vehicleCount * 10,
    approaches: [{ nodeId: 'n1', count: vehicleCount, delaySeconds: avgDelay*vehicleCount, queueLength: currentQueueLen }],
    maxQueueLen: currentQueueLen, currentQueueLen, congestionRatio: 0.5,
  }
}

// ============================================================
// aggregateLaneToSegment
// ============================================================

describe('aggregateLaneToSegment', () => {
  it('returns empty array for empty lane metrics', () => {
    const result = aggregateLaneToSegment([], [])
    expect(result).toEqual([])
  })

  it('aggregates single lane into segment metric', () => {
    const lane = makeLane('seg1:lane:0', 'seg1')
    const lm = makeLaneMetric('seg1:lane:0', 10, 15, 5)

    const result = aggregateLaneToSegment([lm], [lane])

    expect(result).toHaveLength(1)
    expect(result[0].id).toBe('seg1')
    expect(result[0].metric.segmentId).toBe('seg1')
    expect(result[0].metric.avgSpeed).toBeCloseTo(15, 1)
    expect(result[0].metric.delay).toBeCloseTo(5, 1)
    expect(result[0].metric.volume).toBe(100)
  })

  it('computes weighted average speed across multiple lanes', () => {
    const lane0 = makeLane('seg1:lane:0', 'seg1')
    const lane1 = makeLane('seg1:lane:1', 'seg1')
    // lane0: 10 vehicles @ 20 m/s, lane1: 5 vehicles @ 10 m/s
    // weighted avg = (10*20 + 5*10) / 15 = 16.67
    const lm0 = makeLaneMetric('seg1:lane:0', 10, 20, 3)
    const lm1 = makeLaneMetric('seg1:lane:1', 5, 10, 8)

    const result = aggregateLaneToSegment([lm0, lm1], [lane0, lane1])

    expect(result).toHaveLength(1)
    expect(result[0].metric.avgSpeed).toBeCloseTo(16.67, 1)
    // weighted delay: (10*3 + 5*8) / 15 = 4.67
    expect(result[0].metric.delay).toBeCloseTo(4.67, 1)
  })

  it('counts each physical lane once and retains a saturated lane alongside an idle lane', () => {
    const lanes = [makeLane('a','road','BOTH'), makeLane('b','road')]
    const samples = [
      { ...makeLaneMetric('a',0,10,0,1440), pcuPerHour:2160, congestionRatio:1.2 },
      { ...makeLaneMetric('b',0,0,0,0), congestionRatio:0 },
    ]
    const [{ metric }] = aggregateLaneToSegment(samples, lanes)
    expect(metric).toMatchObject({ volume:1440, volumeCapacity:.6, peakLaneRatio:1.2 })
  })

  it('sums volume across lanes', () => {
    const lane0 = makeLane('seg1:lane:0', 'seg1')
    const lane1 = makeLane('seg1:lane:1', 'seg1')
    const lm0 = makeLaneMetric('seg1:lane:0', 5, 20, 3, 200)
    const lm1 = makeLaneMetric('seg1:lane:1', 5, 20, 3, 150)

    const result = aggregateLaneToSegment([lm0, lm1], [lane0, lane1])

    expect(result[0].metric.volume).toBe(350)
  })

  it('groups metrics by segmentId', () => {
    const lane0 = makeLane('seg1:lane:0', 'seg1')
    const lane1 = makeLane('seg2:lane:0', 'seg2')
    const lm0 = makeLaneMetric('seg1:lane:0', 10, 20, 5)
    const lm1 = makeLaneMetric('seg2:lane:0', 5, 10, 10)

    const result = aggregateLaneToSegment([lm0, lm1], [lane0, lane1])

    expect(result).toHaveLength(2)
    const seg1Result = result.find(r => r.id === 'seg1')
    const seg2Result = result.find(r => r.id === 'seg2')
    expect(seg1Result?.metric.avgSpeed).toBeCloseTo(20, 1)
    expect(seg2Result?.metric.avgSpeed).toBeCloseTo(10, 1)
  })

  it('maps delay to LOS grade', () => {
    const lane = makeLane('seg1:lane:0', 'seg1')
    // delay=5 → LOS A
    const lm = makeLaneMetric('seg1:lane:0', 10, 20, 5)

    const result = aggregateLaneToSegment([lm], [lane])
    expect(result[0].metric.los).toBe('A')
  })

  it('maps high delay to LOS F', () => {
    const lane = makeLane('seg1:lane:0', 'seg1')
    const lm = makeLaneMetric('seg1:lane:0', 10, 5, 100)

    const result = aggregateLaneToSegment([lm], [lane])
    expect(result[0].metric.los).toBe('F')
  })

  it('accepts Map inputs', () => {
    const lane = makeLane('seg1:lane:0', 'seg1')
    const lm = makeLaneMetric('seg1:lane:0', 10, 20, 5)

    const lanesMap = new Map([[lane.id, lane]])

    const result = aggregateLaneToSegment([lm], lanesMap)
    expect(result).toHaveLength(1)
  })

  it('skips lane metrics without matching lane', () => {
    const lm = makeLaneMetric('unknown-lane', 10, 20, 5)

    const result = aggregateLaneToSegment([lm], [])
    expect(result).toHaveLength(0)
  })
})

// ============================================================
// aggregateLaneToIntersection
// ============================================================

describe('aggregateLaneToIntersection', () => {
  it('returns empty array for empty metrics', () => {
    const result = aggregateLaneToIntersection([], [], [])
    expect(result).toEqual([])
  })

  it('computes intersection LOS from lane metrics', () => {
    const node = makeNode('n1', ['seg1', 'seg2'])
    const lane0 = makeLane('seg1:lane:0', 'seg1')
    const lane1 = makeLane('seg2:lane:0', 'seg2')
    const lm0 = makeLaneMetric('seg1:lane:0', 10, 15, 25)
    const lm1 = makeLaneMetric('seg2:lane:0', 8, 12, 30)


    const result = aggregateLaneToIntersection(
      [lm0, lm1], [node], [lane0, lane1],
    )

    expect(result).toHaveLength(1)
    expect(result[0].id).toBe('n1')
    expect(result[0].result.nodeId).toBe('n1')
    // weighted delay: (10*25 + 8*30) / 18 = 27.22
    expect(result[0].result.averageDelay).toBeCloseTo(27.22, 1)
    expect(result[0].result.grade).toBe('C') // 27.22 ≤ 35
  })

  it('sums throughput and queue length', () => {
    const node = makeNode('n1', ['seg1', 'seg2'])
    const lane0 = makeLane('seg1:lane:0', 'seg1')
    const lane1 = makeLane('seg2:lane:0', 'seg2')
    const lm0 = makeLaneMetric('seg1:lane:0', 10, 15, 5, 200, 3)
    const lm1 = makeLaneMetric('seg2:lane:0', 8, 12, 5, 150, 2)


    const result = aggregateLaneToIntersection(
      [lm0, lm1], [node], [lane0, lane1],
    )

    expect(result[0].result.throughput).toBe(18 * 720)
    expect(result[0].result.queueLength).toBe(5)
  })

  it('computes approach delays per segment', () => {
    const node = makeNode('n1', ['seg1', 'seg2'])
    const lane0 = makeLane('seg1:lane:0', 'seg1')
    const lane1 = makeLane('seg2:lane:0', 'seg2')
    const lm0 = makeLaneMetric('seg1:lane:0', 10, 15, 20)
    const lm1 = makeLaneMetric('seg2:lane:0', 5, 12, 40)


    const result = aggregateLaneToIntersection(
      [lm0, lm1], [node], [lane0, lane1],
    )

    const approachDelays = result[0].result.approachDelays
    expect(approachDelays.length).toBeGreaterThanOrEqual(1)
    // seg1 approach: 10 vehicles @ delay 20 → avg 20
    const seg1Approach = approachDelays.find(a => a.fromSegmentId === 'seg1')
    expect(seg1Approach?.delay).toBeCloseTo(20, 1)
  })

  it('skips non-intersection nodes (<2 connected segments)', () => {
    const node = makeNode('n1', ['seg1']) // only 1 segment
    const lane = makeLane('seg1:lane:0', 'seg1')
    const lm = makeLaneMetric('seg1:lane:0', 10, 15, 5)


    const result = aggregateLaneToIntersection(
      [lm], [node], [lane],
    )

    expect(result).toHaveLength(0)
  })

  it('skips nodes with no vehicle data', () => {
    const node = makeNode('n1', ['seg1', 'seg2'])

    const result = aggregateLaneToIntersection(
      [], [node], [],
    )

    expect(result).toHaveLength(0)
  })
})

// ============================================================
// computeEvaluation (top-level bridge)
// ============================================================

describe('computeEvaluation', () => {
  it('returns empty results for empty lane metrics', () => {
    const ctx: BridgeContext = {
      lanes: [], nodes: [],
    }
    const result = computeEvaluation([], ctx)
    expect(result.segmentMetrics).toEqual([])
    expect(result.intersectionResults).toEqual([])
  })

  it('computes both segment and intersection results', () => {
    const lane0 = makeLane('seg1:lane:0', 'seg1')
    const lane1 = makeLane('seg2:lane:0', 'seg2')
    const node = makeNode('n1', ['seg1', 'seg2'])

    const lm0 = makeLaneMetric('seg1:lane:0', 10, 20, 5)
    const lm1 = makeLaneMetric('seg2:lane:0', 8, 15, 10)

    const ctx: BridgeContext = {
      lanes: [lane0, lane1],
      nodes: [node],
    }

    const result = computeEvaluation([lm0, lm1], ctx)

    expect(result.segmentMetrics.length).toBeGreaterThan(0)
    expect(result.intersectionResults.length).toBeGreaterThan(0)
  })
})

describe('E01 窗口分母与过期数据', () => {
  it('按车秒合并速度、按过线车次合并延误，窗末空车道仍可有样本', () => {
    const a = makeLaneMetric('a', 1, 10, 40, 720)
    const b = makeLaneMetric('b', 3, 0, 0, 2160)
    a.vehicleCount = b.vehicleCount = 0
    a.vehicleSeconds = 4
    b.vehicleSeconds = 1
    a.density = 8
    b.density = 2
    const [{ metric }] = aggregateLaneToSegment([a,b], [makeLane('a','s'),makeLane('b','s')])
    expect(metric).toMatchObject({ avgSpeed: 8, density: 10, volume: 2880, delay: 10, los: 'A' })
  })

  it('BOTH 两端独立，路网按车次分级，下窗无样本时移除旧结果', () => {
    setActivePinia(createPinia())
    const store = useEvaluationStore()
    const ctx = { lanes: [makeLane('both','s','BOTH')], nodes: [makeNode('a',['s','t']), makeNode('b',['u','s'])] }
    const row = makeLaneMetric('both', 0, 0, 10, 2880)
    row.approaches = [
      { nodeId: 'a', count: 1, delaySeconds: 40, queueLength: 0 },
      { nodeId: 'b', count: 3, delaySeconds: 0, queueLength: 0 },
    ]
    store.updateFromSimulation([row], ctx)
    expect(store.results.get('a')).toMatchObject({ grade: 'D', throughput: 720, sampleCount: 1 })
    expect(store.results.get('b')).toMatchObject({ grade: 'A', throughput: 2160, sampleCount: 3 })
    expect(store.networkLOS).toBe('A')
    store.updateFromSimulation([{ ...row, windowEnd: 10, approaches: [], throughput: 0, avgDelay: null, avgSpeed: null }], ctx)
    expect(store.results.size).toBe(0)
    expect(store.worstIntersectionId).toBeNull()
    expect(store.networkLOS).toBeNull()
    expect(store.segmentMetrics.get('s')).toMatchObject({ avgSpeed: null, density: 0, delay: null, los: null })
  })

  it('反向进口含待行车道队长，未通过的车辆不进入延误分母', () => {
    const a = makeLaneMetric('a', 1, 10, 12, 720)
    const b = makeLaneMetric('b', 0, 0, 0, 0, 4)
    const [{ result }] = aggregateLaneToIntersection([a,b], [makeNode('n1',['s','t'])],
      [makeLane('a','s','BACKWARD'),makeLane('b','t')])
    expect(result).toMatchObject({ queueLength: 4, averageDelay: 12, grade: 'B', sampleCount: 1,
      approachDelays: [{ fromSegmentId: 's', delay: 12 }] })
  })
})

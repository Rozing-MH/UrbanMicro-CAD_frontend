import { describe, it, expect } from 'vitest'
import {
  adjustElevation,
  BRIDGE_MIN_CLEARANCE,
  classifyPointerGesture,
  estimateRoadCost,
  GROUND_MAX_OFFSET,
  MIN_SEGMENT_LENGTH,
  projectOnPolyline,
  resolveDrawSnap,
  TUNNEL_MIN_COVER,
  validateSegment,
} from '@/services/drawingInteractionService'
import type { DrawSnapTarget } from '@/services/drawingInteractionService'
import type { CrossSectionProfile, Point2D, RoadNode, RoadSegment } from '@/types/road-network'

// 1 世界单位 = 10 像素
const PX = 0.1

function pxToUnits(px: number): number {
  return px * PX
}

function makeNode(id: string, x: number, y: number): RoadNode {
  return {
    id,
    position: { x, y },
    elevation: 0,
    controlMode: 'NONE',
    connectedSegmentIds: [],
    polygonVertices: [],
  }
}

function makeProfile(lanes = 2): CrossSectionProfile {
  return {
    id: 'p',
    name: 'p',
    lanes: Array.from({ length: lanes }, (_, i) => ({
      id: `lane-${i}`,
      width: 3.5,
      direction: 'FORWARD' as const,
      type: 'CAR' as const,
      speedLimit: 50,
    })),
    median: { type: 'NONE', width: 0 },
    sidewalk: { leftWidth: 1, rightWidth: 1, hasCurb: true },
    totalWidth: 9,
  }
}

function makeSegment(id: string, start: Point2D, end: Point2D, startNodeId = 'a', endNodeId = 'b'): RoadSegment {
  return {
    id,
    startNodeId,
    endNodeId,
    centerLine: [start, end],
    profile: makeProfile(),
    elevation: { startZ: 0, endZ: 0, mode: 'GROUND' },
    isCurved: false,
    length: Math.hypot(end.x - start.x, end.y - start.y),
  }
}

const baseSnapInput = {
  nodes: new Map<string, RoadNode>(),
  segments: new Map<string, RoadSegment>(),
  pixelsToWorldUnits: pxToUnits,
  gridEnabled: false,
  gridSize: 1,
  disableSnap: false,
  previous: null as DrawSnapTarget | null,
}

// ============================================================
// 点击 / 拖拽判定
// ============================================================

describe('classifyPointerGesture', () => {
  it('位移小于 4px 且时间短判定为点击', () => {
    expect(classifyPointerGesture({ x: 100, y: 100, time: 0 }, { x: 103, y: 101, time: 120 })).toBe('CLICK')
  })

  it('位移达到 4px 判定为拖拽', () => {
    expect(classifyPointerGesture({ x: 100, y: 100, time: 0 }, { x: 104, y: 100, time: 100 })).toBe('DRAG')
  })

  it('按住时间过长判定为拖拽', () => {
    expect(classifyPointerGesture({ x: 100, y: 100, time: 0 }, { x: 101, y: 100, time: 600 })).toBe('DRAG')
  })
})

// ============================================================
// 吸附优先级与滞回
// ============================================================

describe('resolveDrawSnap', () => {
  it('节点优先于更近的网格交点', () => {
    const nodes = new Map([['n1', makeNode('n1', 0.4, 0)]])
    const target = resolveDrawSnap({
      ...baseSnapInput,
      raw: { x: 0, y: 0 },
      nodes,
      gridEnabled: true,
      gridSize: 0.1,
    })
    // 节点距 4px，网格点距 0px，但节点层级更高
    expect(target.kind).toBe('NODE')
    expect(target.nodeId).toBe('n1')
  })

  it('吸附到分段内部时返回投影点与路段 id', () => {
    const segments = new Map([['s1', makeSegment('s1', { x: 0, y: 0 }, { x: 10, y: 0 })]])
    const target = resolveDrawSnap({ ...baseSnapInput, raw: { x: 5, y: 0.3 }, segments })
    expect(target.kind).toBe('SEGMENT')
    expect(target.segmentId).toBe('s1')
    expect(target.point.x).toBeCloseTo(5)
    expect(target.point.y).toBeCloseTo(0)
  })

  it('仅网格在吸附半径内时吸附网格，否则自由落点', () => {
    const grid = resolveDrawSnap({ ...baseSnapInput, raw: { x: 0.4, y: 0.4 }, gridEnabled: true, gridSize: 1 })
    expect(grid.kind).toBe('GRID')
    expect(grid.point).toEqual({ x: 0, y: 0 })

    const free = resolveDrawSnap({ ...baseSnapInput, raw: { x: 0.9, y: 0.9 }, gridEnabled: false })
    expect(free.kind).toBe('FREE')
    expect(free.point).toEqual({ x: 0.9, y: 0.9 })
  })

  it('滞回：已吸附节点在 18px 内保持不变', () => {
    const nodes = new Map([['n1', makeNode('n1', 0, 0)]])
    const previous: DrawSnapTarget = { kind: 'NODE', point: { x: 0, y: 0 }, nodeId: 'n1', distancePx: 0 }
    // 15px 外（1.5 单位）仍保留
    const target = resolveDrawSnap({ ...baseSnapInput, raw: { x: 1.5, y: 0 }, nodes, previous })
    expect(target.kind).toBe('NODE')
    expect(target.nodeId).toBe('n1')
  })

  it('滞回：拖到 18px 之外释放吸附', () => {
    const nodes = new Map([['n1', makeNode('n1', 0, 0)]])
    const previous: DrawSnapTarget = { kind: 'NODE', point: { x: 0, y: 0 }, nodeId: 'n1', distancePx: 0 }
    const target = resolveDrawSnap({ ...baseSnapInput, raw: { x: 2.5, y: 0 }, nodes, previous })
    expect(target.kind).toBe('FREE')
  })

  it('Alt 禁用吸附时只返回自由落点', () => {
    const nodes = new Map([['n1', makeNode('n1', 0, 0)]])
    const target = resolveDrawSnap({
      ...baseSnapInput,
      raw: { x: 0.1, y: 0 },
      nodes,
      disableSnap: true,
      gridEnabled: true,
    })
    expect(target.kind).toBe('FREE')
    expect(target.point).toEqual({ x: 0.1, y: 0 })
  })
})

describe('projectOnPolyline', () => {
  it('投影到折线最近段', () => {
    const proj = projectOnPolyline({ x: 3, y: 2 }, [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }])
    expect(proj).toEqual({ x: 3, y: 0 })
  })
})

// ============================================================
// 高程
// ============================================================

describe('adjustElevation', () => {
  it('地面模式夹紧在允许偏移内', () => {
    expect(adjustElevation(GROUND_MAX_OFFSET - 0.1, 'GROUND', 1)).toBeCloseTo(GROUND_MAX_OFFSET)
    expect(adjustElevation(-GROUND_MAX_OFFSET + 0.1, 'GROUND', -1)).toBeCloseTo(-GROUND_MAX_OFFSET)
  })

  it('高架模式不低于最小净空', () => {
    expect(adjustElevation(0, 'BRIDGE', 0.5)).toBeCloseTo(BRIDGE_MIN_CLEARANCE)
  })

  it('隧道模式不浅于覆土厚度', () => {
    expect(adjustElevation(0, 'TUNNEL', -0.5)).toBeCloseTo(-TUNNEL_MIN_COVER)
  })

  it('自由模式不做夹紧', () => {
    expect(adjustElevation(0, 'ANARCHY', -100)).toBe(-100)
  })
})

// ============================================================
// 有效性
// ============================================================

const validBase = {
  centerLine: [{ x: 0, y: 0 }, { x: 20, y: 0 }],
  length: 20,
  slopePct: 0,
  slopeLimit: 5,
  allowSteep: false,
  existingSegments: [] as RoadSegment[],
  startNodeId: null as string | null,
}

describe('validateSegment', () => {
  it('过短路段无效', () => {
    const result = validateSegment({ ...validBase, centerLine: [{ x: 0, y: 0 }, { x: 1, y: 0 }], length: MIN_SEGMENT_LENGTH - 0.5 })
    expect(result.valid).toBe(false)
    expect(result.reason).toContain('过短')
  })

  it('坡度超限默认无效，允许陡坡后有效', () => {
    expect(validateSegment({ ...validBase, slopePct: 8 }).valid).toBe(false)
    expect(validateSegment({ ...validBase, slopePct: 8, allowSteep: true }).valid).toBe(true)
  })

  it('与既有道路交叉判定为自相交', () => {
    const crossing = [makeSegment('s2', { x: 10, y: -5 }, { x: 10, y: 5 }, 'c', 'd')]
    const result = validateSegment({ ...validBase, existingSegments: crossing })
    expect(result.valid).toBe(false)
    expect(result.reason).toContain('自相交')
  })

  it('与起点节点相连的路段端点相接不算自相交', () => {
    const attached = [makeSegment('s2', { x: 20, y: 0 }, { x: 20, y: 10 }, 'b', 'c')]
    const result = validateSegment({ ...validBase, existingSegments: attached, startNodeId: 'b' })
    expect(result.valid).toBe(true)
  })
})

describe('estimateRoadCost', () => {
  it('按车道·米计价', () => {
    expect(estimateRoadCost(10, makeProfile(3))).toBe(10 * 3 * 1200)
  })
})
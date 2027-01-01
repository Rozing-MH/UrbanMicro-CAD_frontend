import { roadEditing } from '@/services/roadEditing'
import { describe, it, expect } from 'vitest'
import {
  adjustElevation,
  classifyPointerGesture,
  estimateRoadCost,
  projectOnPolyline,
  resolveDrawSnap,
  validateSegment,
} from '@/services/drawingInteractionService'
import type { DrawSnapTarget } from '@/services/drawingInteractionService'
import type { CrossSectionProfile, Point2D, RoadNode, RoadSegment } from '@/types/road-network'

// 1 世界单位 = 10 像素
const PX = 0.1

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
  project: ({x, y}: Point2D) => ({ x: x / PX, y: y / PX, depth: 1 }),
  roadEnabled: true,
  gridEnabled: false,
  gridSize: 1,
  disableSnap: false,
  previous: null as DrawSnapTarget | null,
}

it('U35 projects a ramp target at its actual elevation and keeps perspective stationing on a slope', () => {
  const host = makeSegment('host',{x:0,y:0},{x:100,y:0})
  host.centerLine.splice(1,0,{x:10,y:0})
  host.elevation = { startZ:4, endZ:14, mode:'BRIDGE' }
  const project = (p:Point2D,z=0) => ({ x:p.x*100/(100+p.x), y:(p.y-z)*100/(100+p.x), depth:100+p.x })
  const input = { ...baseSnapInput, project, rampSnap:true, segments:new Map([[host.id,host]]),
    raw:{x:40,y:-8} }
  const hit = resolveDrawSnap(input)
  expect(hit.segmentId).toBe('host')
  expect(hit.point.x).toBeCloseTo(40,8)
  expect(hit.elevation).toBeCloseTo(8,8)
  expect(resolveDrawSnap({...input,previous:hit,disableSnap:true}).kind).toBe('FREE')
  expect(resolveDrawSnap({...input,previous:hit,rampSnap:false}).kind).toBe('FREE')
  expect(resolveDrawSnap({...input,previous:hit,roadEnabled:false}).kind).toBe('FREE')
})

it('G01 filters node priority and hysteresis by local elevation before selecting the closest road', () => {
  const ground = makeSegment('ground', { x: 0, y: 0 }, { x: 100, y: 0 })
  const ramp = { ...ground, id: 'ramp', elevation: { ...ground.elevation, endZ: 10 } }
  const input = { ...baseSnapInput, raw: { x: 30, y: 0 },
    nodes: new Map([['n', makeNode('n', 30, 0)]]),
    segments: new Map([['ground', ground], ['ramp', ramp]]) }
  const previous = resolveDrawSnap(input)
  expect(previous.nodeId).toBe('n')
  expect(resolveDrawSnap({ ...input, previous, elevation: 3 }).segmentId).toBe('ramp')
  expect(resolveDrawSnap({ ...input, previous, elevation: 5 }).kind).toBe('FREE')
})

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
  it('原点左下方吸附到零后与 JSON 往返结果一致', () => {
    const { point } = resolveDrawSnap({ ...baseSnapInput, gridEnabled: true, raw: { x: -0.001, y: -0.1 } })
    expect(point).toEqual({ x: 0, y: 0 })
  })

  it('相机背后的一端不影响可见部分的吸附', () => {
    const segments = new Map([['s', makeSegment('s', { x: -20, y: 0 }, { x: 10, y: 0 })]])
    const snap = resolveDrawSnap({
      ...baseSnapInput, segments, raw: { x: 1, y: 1 },
      project: ({ x, y }) => ({ x: x / (1 + x / 10), y, depth: 1 + x / 10 }),
    })
    expect(snap.kind).toBe('SEGMENT')
    expect(snap.point.x).toBeCloseTo(1)
  })

  it('按透视投影反算路中落点，屏幕中点不等于世界中点', () => {
    const segments = new Map([['s1', makeSegment('s1', { x: 0, y: 0 }, { x: 10, y: 0 })]])
    const target = resolveDrawSnap({
      ...baseSnapInput, segments, raw: { x: 10 / 3, y: 1 },
      project: ({ x, y }) => ({ x: x * 10 / (1 + x / 10), y, depth: 1 + x / 10 }),
    })
    expect(target.point.x).toBeCloseTo(10 / 3)
    expect(target.point.y).toBe(0)
    expect(target.distancePx).toBeCloseTo(1)
  })

  it('分段滞回期间可优先吸附端点，关闭道路吸附后立即释放', () => {
    const input = { ...baseSnapInput, nodes: new Map([['n', makeNode('n', 0, 0)]]),
      segments: new Map([['s', makeSegment('s', { x: 0, y: 0 }, { x: 10, y: 0 })]]) }
    const previous = resolveDrawSnap({ ...input, raw: { x: 5, y: 0 } })
    const near = { ...input, previous, raw: { x: 0.6, y: 0 } }
    expect(resolveDrawSnap(near).nodeId).toBe('n')
    expect(resolveDrawSnap({ ...near, roadEnabled: false }).kind).toBe('FREE')
  })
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
    expect(adjustElevation(roadEditing.groundMaxOffset - 0.1, 'GROUND', 1)).toBeCloseTo(roadEditing.groundMaxOffset)
    expect(adjustElevation(-roadEditing.groundMaxOffset + 0.1, 'GROUND', -1)).toBeCloseTo(-roadEditing.groundMaxOffset)
  })

  it('高架模式不低于最小净空', () => {
    expect(adjustElevation(0, 'BRIDGE', 0.5)).toBeCloseTo(roadEditing.bridgeMinClearance)
  })

  it('隧道模式不浅于覆土厚度', () => {
    expect(adjustElevation(0, 'TUNNEL', -0.5)).toBeCloseTo(-roadEditing.tunnelMinCover)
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
}

describe('validateSegment', () => {
  it.each([
    [[0,0],[100,0],[1,20],[1,-20]],
    [[0,0],[50,0],[50,50],[0,0]],
    [[0,0],[50,0],[20,0]],
    [[0,0],[25,0],[50,0],[25,25],[25,0]],
  ])('拒绝手绘近端自交、闭环、折返和采样点自接', (...points) => {
    const centerLine = points.map(([x,y]) => ({ x, y }))
    expect(validateSegment({ ...validBase, centerLine }).reason).toContain('自相交')
  })

  it.each([0.2, 0.5, 4.9, 4.99, 5, 5.1])('最短 5 米，验证 %sm', length => {
    expect(validateSegment({ ...validBase, length }).valid).toBe(length >= 5)
  })

  it('过短路段无效', () => {
    const result = validateSegment({ ...validBase, centerLine: [{ x: 0, y: 0 }, { x: 1, y: 0 }], length: roadEditing.minSegmentLength - 0.5 })
    expect(result.valid).toBe(false)
    expect(result.reason).toContain('过短')
  })

  it('坡度超限默认无效，允许陡坡后有效', () => {
    expect(validateSegment({ ...validBase, slopePct: 8 }).valid).toBe(false)
    expect(validateSegment({ ...validBase, slopePct: 8, allowSteep: true }).valid).toBe(true)
  })

  it('跨既有道路合法：路口由拓扑愈合生成', () => {
    // 竖直折线穿过既有横向道路的位置，校验本身不再拦截
    const result = validateSegment({
      ...validBase,
      centerLine: [{ x: 10, y: -5 }, { x: 10, y: 5 }],
      length: 10,
    })
    expect(result.valid).toBe(true)
    expect(result.reason).toBeNull()
  })

  it('端点落在既有道路中部（T 型连接）合法', () => {
    const result = validateSegment({
      ...validBase,
      centerLine: [{ x: 0, y: 0 }, { x: 10, y: 0 }],
      length: 10,
    })
    expect(result.valid).toBe(true)
  })

  it('8 字形自交折线无效', () => {
    const figureEight = [
      { x: 0, y: 0 },
      { x: 20, y: 20 },
      { x: 0, y: 20 },
      { x: 20, y: 0 },
    ]
    const result = validateSegment({ ...validBase, centerLine: figureEight, length: 76.57 })
    expect(result.valid).toBe(false)
    expect(result.reason).toContain('自相交')
  })
})

describe('estimateRoadCost', () => {
  it('按车道·米计价', () => {
    expect(estimateRoadCost(10, makeProfile(3))).toBe(10 * 3 * 1200)
  })
})

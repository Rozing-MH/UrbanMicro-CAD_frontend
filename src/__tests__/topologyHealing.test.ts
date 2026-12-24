import { junctionLayout, junctionHandles, junctionSurface } from '@/services/junctionGeometry'
import { describe, it, expect } from 'vitest'
import {
  healOnSegmentAdd,
  healOnSegmentRemove,
  splitIntersections,
  reshapeWarning,
  straightJunctionPreview,
  mergeDegenerateNodes,
  recalculateBoundary,
} from '@/services/topologyHealingService'
import type { RoadNode, RoadSegment, RoadNetwork, Point2D } from '@/types/road-network'

// ============================================================
// Test Data Helpers
// ============================================================

let idCounter = 0
function genId(): string {
  return `gen_${++idCounter}`
}

function resetIdCounter(): void {
  idCounter = 0
}

function makeNode(id: string, position: Point2D, connectedSegmentIds: string[] = []): RoadNode {
  return {
    id, position, elevation: 0,
    controlMode: 'NONE', connectedSegmentIds, polygonVertices: [],
  }
}

function makeSegment(
  id: string, startNodeId: string, endNodeId: string,
  start: Point2D, end: Point2D,
  startZ = 0, endZ = 0,
): RoadSegment {
  const centerLine = [start, end]
  const dx = end.x - start.x
  const dy = end.y - start.y
  const length = Math.sqrt(dx * dx + dy * dy)
  return {
    id, startNodeId, endNodeId, length,
    centerLine,
    profile: { id: 'default', name: 'Default', lanes: [], totalWidth: 7, median: { type: 'NONE', width: 0 }, sidewalk: { leftWidth: 0, rightWidth: 0, hasCurb: true } },
    elevation: { startZ, endZ, mode: 'GROUND' },
    isCurved: false,
  } as RoadSegment
}

function makeNetwork(nodes: RoadNode[] = [], segments: RoadSegment[] = []): RoadNetwork {
  return {
    nodes: new Map(nodes.map(n => [n.id, n])),
    segments: new Map(segments.map(s => [s.id, s])),
    lanes: new Map(),
    laneArrows: new Map(),
    halfEdges: new Map(),
  }
}

// ============================================================
// healOnSegmentAdd
// ============================================================

describe('G01 elevation-aware crossings', () => {
  function horizontal(id: string, z: number) {
    return makeSegment(id, id + 'a', id + 'b', { x: -50, y: 0 }, { x: 50, y: 0 }, z, z)
  }
  function vertical(id: string, z: number, x = 0) {
    return makeSegment(id, id + 'c', id + 'd', { x, y: -50 }, { x, y: 50 }, z, z)
  }

  it('groups two independent junctions at the same XY in a batch', () => {
    const network = makeNetwork([], [horizontal('a', 0), vertical('b', 10), horizontal('c', 10), vertical('d', 0)])
    const result = splitIntersections(network, genId)
    expect(result.newNodes).toHaveLength(2)
    expect(result.newSegments).toHaveLength(8)
    for (const node of result.newNodes) {
      const arms = result.newSegments.filter(s => s.startNodeId === node.id || s.endNodeId === node.id)
      expect(arms).toHaveLength(4)
      expect(arms.every(s => s.elevation.startZ === node.elevation && s.elevation.endZ === node.elevation)).toBe(true)
    }
  })

  it('uses distance along the whole polyline for both profiles, independent of mode and order', () => {
    const slope = horizontal('s', 0)
    slope.centerLine = [{ x: -20, y: -10 }, { x: -20, y: 0 }, { x: 70, y: 0 }]
    slope.elevation.endZ = 10
    const crossing = vertical('v', 5)
    crossing.elevation = { startZ: 5, endZ: 1, mode: 'BRIDGE' }
    for (const [draw, host] of [[slope, crossing], [crossing, slope]]) {
      const result = healOnSegmentAdd(draw, makeNetwork([], [host]), genId)
      expect(result.newNodes.map(n => n.elevation)).toEqual([3])
      expect(result.newSegments).toHaveLength(4)
    }
    crossing.elevation.endZ = 2
    expect(splitIntersections(makeNetwork([], [slope, crossing]), genId).newSegments).toHaveLength(0)
  })

  it.each([[1e-6, 4], [1.1e-6, 1], [-2, 1], [10, 1]])('shares a node only within tolerance at %f m', (z, count) => {
    const draw = vertical('v', z)
    draw.elevation.mode = 'ANARCHY'
    expect(healOnSegmentAdd(draw, makeNetwork([], [horizontal('h', 0)]), genId).newSegments).toHaveLength(count)
  })

  it('ignores short pieces and reshape intersections on another layer, including collinear spans', () => {
    const net = makeNetwork([], [horizontal('h', 0)])
    const draw = vertical('v', 10, 49)
    expect(straightJunctionPreview(draw, net)).toEqual({ minGap: 10 })
    expect(reshapeWarning(draw, draw.centerLine, net.segments)).toBeNull()
    const parallel = horizontal('p', 10)
    expect(reshapeWarning(parallel, parallel.centerLine, net.segments)).toBeNull()
    parallel.elevation.endZ = -10
    expect(reshapeWarning(parallel, parallel.centerLine, net.segments)).toMatch(/重叠/)
    expect(straightJunctionPreview(vertical('v', 0, 49), net).warning).toMatch(/5m/)
  })
})

describe('healOnSegmentAdd', () => {
  beforeEach(resetIdCounter)

  it('returns drawn segment unchanged when no intersections', () => {
    const n1 = makeNode('n1', { x: 0, y: 0 })
    const n2 = makeNode('n2', { x: 100, y: 0 })
    const n3 = makeNode('n3', { x: 0, y: 100 })
    const n4 = makeNode('n4', { x: 100, y: 100 })
    const existingSeg = makeSegment('s1', 'n1', 'n2', { x: 0, y: 0 }, { x: 100, y: 0 })
    const newSeg = makeSegment('s2', 'n3', 'n4', { x: 0, y: 100 }, { x: 100, y: 100 })
    const network = makeNetwork([n1, n2, n3, n4], [existingSeg])

    const result = healOnSegmentAdd(newSeg, network, genId)
    expect(result.newNodes).toHaveLength(0)
    // 新路段总是被重新登记（可能被端点吸附改写），未打断时是原样克隆
    expect(result.newSegments).toHaveLength(1)
    expect(result.newSegments[0].id).toBe('s2')
    expect(result.removedSegmentIds).toEqual(['s2'])
    expect(result.newSegmentSplits.points).toHaveLength(0)
    expect(result.tJunctionNodeIds).toHaveLength(0)
    expect(result.mergedNodeIds).toHaveLength(0)
  })

  it('detects intersection and splits the existing segment', () => {
    const n1 = makeNode('n1', { x: 0, y: 50 })
    const n2 = makeNode('n2', { x: 100, y: 50 })
    const n3 = makeNode('n3', { x: 50, y: 0 })
    const n4 = makeNode('n4', { x: 50, y: 100 })
    // Horizontal segment
    const existingSeg = makeSegment('s1', 'n1', 'n2', { x: 0, y: 50 }, { x: 100, y: 50 })
    // Vertical segment (crosses horizontal at x=50, y=50)
    const newSeg = makeSegment('s2', 'n3', 'n4', { x: 50, y: 0 }, { x: 50, y: 100 })
    const network = makeNetwork([n1, n2, n3, n4], [existingSeg])

    const result = healOnSegmentAdd(newSeg, network, genId)

    // The existing segment should be split into two sub-segments
    expect(result.newNodes.length).toBeGreaterThanOrEqual(1)
    expect(result.newSegments.length).toBeGreaterThanOrEqual(2)
    expect(result.removedSegmentIds).toContain('s1')
  })

  it('skips segments sharing endpoint nodes', () => {
    const n1 = makeNode('n1', { x: 0, y: 0 })
    const n2 = makeNode('n2', { x: 100, y: 0 })
    const n3 = makeNode('n3', { x: 100, y: 100 })
    const seg1 = makeSegment('s1', 'n1', 'n2', { x: 0, y: 0 }, { x: 100, y: 0 })
    const seg2 = makeSegment('s2', 'n2', 'n3', { x: 100, y: 0 }, { x: 100, y: 100 }) // shares n2
    const network = makeNetwork([n1, n2, n3], [seg1])

    const result = healOnSegmentAdd(seg2, network, genId)
    // Segments sharing an endpoint should NOT be considered intersecting:
    // 共享端点已连通，不打断，新路段只是原样重新登记
    expect(result.newNodes).toHaveLength(0)
    expect(result.newSegments).toHaveLength(1)
    expect(result.newSegments[0].id).toBe('s2')
    expect(result.removedSegmentIds).toEqual(['s2'])
  })

  it('generates half-edge definitions for new segments', () => {
    const n1 = makeNode('n1', { x: 0, y: 50 })
    const n2 = makeNode('n2', { x: 100, y: 50 })
    const n3 = makeNode('n3', { x: 50, y: 0 })
    const n4 = makeNode('n4', { x: 50, y: 100 })
    const existingSeg = makeSegment('s1', 'n1', 'n2', { x: 0, y: 50 }, { x: 100, y: 50 })
    const newSeg = makeSegment('s2', 'n3', 'n4', { x: 50, y: 0 }, { x: 50, y: 100 })
    const network = makeNetwork([n1, n2, n3, n4], [existingSeg])

    const result = healOnSegmentAdd(newSeg, network, genId)

    // Should have half-edge definitions for each new segment
    expect(result.halfEdgeDefs.length).toBeGreaterThanOrEqual(4) // 2 segments × 2 directions
    expect(result.removedHalfEdgeIds).toContain('s1:he:forward')
    expect(result.removedHalfEdgeIds).toContain('s1:he:backward')
  })
})

// ============================================================
// healOnSegmentRemove
// ============================================================

describe('healOnSegmentRemove', () => {
  it('identifies orphan nodes after segment removal', () => {
    const n1 = makeNode('n1', { x: 0, y: 0 }, ['s1'])
    const n2 = makeNode('n2', { x: 100, y: 0 }, ['s1'])
    const seg = makeSegment('s1', 'n1', 'n2', { x: 0, y: 0 }, { x: 100, y: 0 })
    const network = makeNetwork([n1, n2], [seg])

    const result = healOnSegmentRemove('s1', network)
    expect(result.orphanNodeIds).toHaveLength(2)
    expect(result.orphanNodeIds).toContain('n1')
    expect(result.orphanNodeIds).toContain('n2')
  })

  it('updates connectedSegmentIds for non-orphan nodes', () => {
    const n1 = makeNode('n1', { x: 0, y: 0 }, ['s1', 's2'])
    const n2 = makeNode('n2', { x: 100, y: 0 }, ['s1'])
    const seg1 = makeSegment('s1', 'n1', 'n2', { x: 0, y: 0 }, { x: 100, y: 0 })
    const seg2 = makeSegment('s2', 'n1', 'n3', { x: 0, y: 0 }, { x: 0, y: 100 })
    const network = makeNetwork([n1, n2], [seg1, seg2])

    const result = healOnSegmentRemove('s1', network)
    // n1 should be updated (still has s2), n2 should be orphan
    expect(result.orphanNodeIds).toContain('n2')
    expect(result.updatedNodes.some(u => u.id === 'n1' && u.connectedSegmentIds.includes('s2'))).toBe(true)
  })

  it('includes half-edge IDs for the removed segment', () => {
    const seg = makeSegment('s1', 'n1', 'n2', { x: 0, y: 0 }, { x: 100, y: 0 })
    const network = makeNetwork([], [seg])

    const result = healOnSegmentRemove('s1', network)
    expect(result.removedHalfEdgeIds).toContain('s1:he:forward')
    expect(result.removedHalfEdgeIds).toContain('s1:he:backward')
  })

  it('handles missing segment gracefully', () => {
    const network = makeNetwork()
    const result = healOnSegmentRemove('nonexistent', network)
    expect(result.removedHalfEdgeIds).toHaveLength(2) // always generates these
    expect(result.orphanNodeIds).toHaveLength(0)
  })
})

// ============================================================
// mergeDegenerateNodes
// ============================================================

describe('mergeDegenerateNodes', () => {
  it('finds nodes with zero connected segments', () => {
    const n1 = makeNode('n1', { x: 0, y: 0 }, [])
    const n2 = makeNode('n2', { x: 100, y: 0 }, ['s1'])
    const network = makeNetwork([n1, n2])

    const orphans = mergeDegenerateNodes(network)
    expect(orphans).toContain('n1')
    expect(orphans).not.toContain('n2')
  })

  it('returns empty for network with no orphans', () => {
    const n1 = makeNode('n1', { x: 0, y: 0 }, ['s1'])
    const network = makeNetwork([n1])

    const orphans = mergeDegenerateNodes(network)
    expect(orphans).toHaveLength(0)
  })
})

// ============================================================
// splitIntersections
// ============================================================

describe('splitIntersections', () => {
  it('R03 splits the same host at all crossings in one pass, regardless of input order', () => {
    const points = [[0, 0], [100, 0], [75, -50], [75, 50], [25, -50], [25, 50]]
    const nodes = points.map(([x, y], i) => makeNode('n' + i, { x, y }))
    const segments = [0, 2, 4].map(i => makeSegment('s' + i, nodes[i].id, nodes[i + 1].id,
      nodes[i].position, nodes[i + 1].position))
    const result = splitIntersections(makeNetwork(nodes, segments), genId)
    expect(result.removedSegmentIds.sort()).toEqual(['s0', 's2', 's4'])
    expect(result.newNodes).toHaveLength(2)
    expect(result.newSegments).toHaveLength(7)
    expect(result.halfEdgeDefs).toHaveLength(14)
    for (const n of result.newNodes) {
      expect(result.newSegments.filter(s => [s.startNodeId, s.endNodeId].includes(n.id))).toHaveLength(4)
    }
  })

  beforeEach(resetIdCounter)

  it('finds no intersections for non-crossing segments', () => {
    const n1 = makeNode('n1', { x: 0, y: 0 })
    const n2 = makeNode('n2', { x: 100, y: 0 })
    const n3 = makeNode('n3', { x: 0, y: 100 })
    const n4 = makeNode('n4', { x: 100, y: 100 })
    const seg1 = makeSegment('s1', 'n1', 'n2', { x: 0, y: 0 }, { x: 100, y: 0 })
    const seg2 = makeSegment('s2', 'n3', 'n4', { x: 0, y: 100 }, { x: 100, y: 100 })
    const network = makeNetwork([n1, n2, n3, n4], [seg1, seg2])

    const result = splitIntersections(network, genId)
    expect(result.newNodes).toHaveLength(0)
    expect(result.newSegments).toHaveLength(0)
  })

  it('detects crossing segments and splits them', () => {
    const n1 = makeNode('n1', { x: 0, y: 50 })
    const n2 = makeNode('n2', { x: 100, y: 50 })
    const n3 = makeNode('n3', { x: 50, y: 0 })
    const n4 = makeNode('n4', { x: 50, y: 100 })
    const seg1 = makeSegment('s1', 'n1', 'n2', { x: 0, y: 50 }, { x: 100, y: 50 })
    const seg2 = makeSegment('s2', 'n3', 'n4', { x: 50, y: 0 }, { x: 50, y: 100 })
    const network = makeNetwork([n1, n2, n3, n4], [seg1, seg2])

    const result = splitIntersections(network, genId)

    // R03: both segments share the same junction, including in the batch API.
    expect(result.newNodes).toHaveLength(1)
    expect(result.newSegments).toHaveLength(4)
    for (const seg of result.newSegments) {
      expect([seg.startNodeId, seg.endNodeId]).toContain(result.newNodes[0].id)
    }
    expect(result.removedSegmentIds).toContain('s1')
    expect(result.removedSegmentIds).toContain('s2')
  })
})

// ============================================================
// healOnSegmentAdd：十字路口 / T 型连接 / 端点合并
// ============================================================

describe('healOnSegmentAdd junction topology', () => {
  beforeEach(resetIdCounter)

  it('creates a four-way junction: both segments split at one shared node', () => {
    const n1 = makeNode('n1', { x: 0, y: 50 })
    const n2 = makeNode('n2', { x: 100, y: 50 })
    const n3 = makeNode('n3', { x: 50, y: 0 })
    const n4 = makeNode('n4', { x: 50, y: 100 })
    const s1 = makeSegment('s1', 'n1', 'n2', { x: 0, y: 50 }, { x: 100, y: 50 })
    const s2 = makeSegment('s2', 'n3', 'n4', { x: 50, y: 0 }, { x: 50, y: 100 })
    const network = makeNetwork([n1, n2, n3, n4], [s1, s2])

    const result = healOnSegmentAdd(s2, network, genId)

    // 仅新建 1 个路口节点，既有段与新段各拆成两半
    expect(result.newNodes).toHaveLength(1)
    const junctionNodeId = result.newNodes[0].id
    expect(result.newSegments).toHaveLength(4)
    expect(result.removedSegmentIds.sort()).toEqual(['s1', 's2'])

    // 4 条半路段的端点都引用同一个路口节点
    const references = result.newSegments.flatMap((seg) => [seg.startNodeId, seg.endNodeId])
    expect(references.filter((id) => id === junctionNodeId)).toHaveLength(4)

    // 半边：4 段 × 2 条，其中 4 条以路口节点为起点
    expect(result.halfEdgeDefs).toHaveLength(8)
    expect(result.halfEdgeDefs.filter((he) => he.originNodeId === junctionNodeId)).toHaveLength(4)

    // 新路段自身的打断计划与路口节点一致
    expect(result.newSegmentSplits.points).toHaveLength(1)
    expect(result.newSegmentSplits.nodeIds).toEqual([junctionNodeId])
  })

  it('creates a T junction that reuses the drawn endpoint node id', () => {
    const n1 = makeNode('n1', { x: 0, y: 50 })
    const n2 = makeNode('n2', { x: 100, y: 50 })
    const n3 = makeNode('n3', { x: 50, y: 0 })
    const n4 = makeNode('n4', { x: 50, y: 50 })
    const s1 = makeSegment('s1', 'n1', 'n2', { x: 0, y: 50 }, { x: 100, y: 50 })
    const s2 = makeSegment('s2', 'n3', 'n4', { x: 50, y: 0 }, { x: 50, y: 50 })
    const network = makeNetwork([n1, n2, n3, n4], [s1, s2])

    const result = healOnSegmentAdd(s2, network, genId)

    // 不新建节点：既有段用绘制端点节点 id 打断（T 型连接）
    expect(result.newNodes).toHaveLength(0)
    expect(result.tJunctionNodeIds).toEqual(['n4'])

    // 既有段拆成两半（另加原样登记的新段），两半都在 n4 处相接
    const halves = result.newSegments.filter(
      (seg) => seg.id !== 's2' && (seg.startNodeId === 'n4' || seg.endNodeId === 'n4'),
    )
    expect(halves).toHaveLength(2)
    expect(result.newSegments).toHaveLength(3)
    expect(halves.map((seg) => seg.id)).not.toContain('s1')

    // 新段自身无内部打断
    expect(result.newSegmentSplits.nodeIds).toHaveLength(0)
    expect(result.mergedNodeIds).toHaveLength(0)
  })

  it('merges a drawn endpoint onto an existing node when within 0.5 m', () => {
    const n1 = makeNode('n1', { x: 0, y: 50 })
    const n2 = makeNode('n2', { x: 100, y: 50 })
    const n3 = makeNode('n3', { x: 50, y: 0 })
    const n4 = makeNode('n4', { x: 0.3, y: 50 })
    const s1 = makeSegment('s1', 'n1', 'n2', { x: 0, y: 50 }, { x: 100, y: 50 })
    const s2 = makeSegment('s2', 'n3', 'n4', { x: 50, y: 0 }, { x: 0.3, y: 50 })
    const network = makeNetwork([n1, n2, n3, n4], [s1, s2])

    const result = healOnSegmentAdd(s2, network, genId)

    // 端点并入既有节点 n1，不打断既有段、不新建节点
    expect(result.mergedNodeIds).toEqual(['n4'])
    expect(result.tJunctionNodeIds).toHaveLength(0)
    expect(result.newNodes).toHaveLength(0)
    expect(result.newSegments).toHaveLength(1)
    expect(result.newSegments[0].endNodeId).toBe('n1')
    expect(result.newSegmentSplits.nodeIds).toHaveLength(0)
  })

  it('does not connect when the endpoint is farther than the contact tolerance', () => {
    const n1 = makeNode('n1', { x: 0, y: 50 })
    const n2 = makeNode('n2', { x: 100, y: 50 })
    const n3 = makeNode('n3', { x: 50, y: 0 })
    // 端点在既有段前 3m 停下（不穿越），3m > min(2, 半宽 3.5)
    const n4 = makeNode('n4', { x: 50, y: 47 })
    const s1 = makeSegment('s1', 'n1', 'n2', { x: 0, y: 50 }, { x: 100, y: 50 })
    const s2 = makeSegment('s2', 'n3', 'n4', { x: 50, y: 0 }, { x: 50, y: 47 })
    const network = makeNetwork([n1, n2, n3, n4], [s1, s2])

    const result = healOnSegmentAdd(s2, network, genId)

    expect(result.tJunctionNodeIds).toHaveLength(0)
    expect(result.mergedNodeIds).toHaveLength(0)
    expect(result.newNodes).toHaveLength(0)
    expect(result.removedSegmentIds).toEqual(['s2'])
  })
})

// ============================================================
// recalculateBoundary：局部 ribbon 并集（不是整段铺面）
// ============================================================

function polygonArea(polygon: { x: number; y: number }[]): number {
  let sum = 0
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i]
    const b = polygon[(i + 1) % polygon.length]
    sum += a.x * b.y - b.x * a.y
  }
  return Math.abs(sum) / 2
}

describe('recalculateBoundary', () => {
  it('G03 samples a 2m circular fillet and preserves both grade seams when tilting its tangent', () => {
    const n = makeNode('j',{x:0,y:0},['a','b'])
    const a = makeSegment('a','j','east',n.position,{x:100,y:0},0,4)
    const b = makeSegment('b','north','j',{x:0,y:100},n.position,2,0)
    const layout = junctionLayout(n,new Map([[a.id,a],[b.id,b]]))!
    n.polygonVertices = layout.vertices
    n.tangentHandles = junctionHandles(n)
    const h = n.tangentHandles[2]
    h.length = 2
    const mesh = junctionSurface(n,layout)!
    // Width 7, tangent points at (5.5,3.5) and (3.5,5.5).
    for (let i = 3; i <= 15; i++) {
      const [x,y,z] = mesh.positions.slice(3*i,3*i+3)
      expect(Math.hypot(x-5.5,z-5.5)).toBeCloseTo(2,5)
      expect(y).toBe(0)
    }
    h.direction = { x:-.5, y:Math.SQRT1_2, z:.5 }
    const tilted = junctionSurface(n,layout)!
    expect(tilted.positions).not.toEqual(mesh.positions)
    for (const i of [1,2,16,17]) {
      expect(tilted.positions[i*3+1]).toBeCloseTo(i<3 ? .26 : .13,5)
      expect(tilted.positions.slice(i*3,i*3+3)).toEqual(mesh.positions.slice(i*3,i*3+3))
    }
  })

  it('keeps the pavement local instead of extending over full-length roads', () => {
    const halfWidth = 3.5
    const junction = makeNode('j', { x: 50, y: 50 }, ['s1', 's2'])
    const n1 = makeNode('n1', { x: 100, y: 50 })
    const n2 = makeNode('n2', { x: 50, y: 100 })
    const s1 = makeSegment('s1', 'j', 'n1', { x: 50, y: 50 }, { x: 100, y: 50 })
    const s2 = makeSegment('s2', 'j', 'n2', { x: 50, y: 50 }, { x: 50, y: 100 })
    const nodes = new Map([junction, n1, n2].map((n) => [n.id, n]))
    const segments = new Map([s1, s2].map((s) => [s.id, s]))

    const polygon = recalculateBoundary('j', nodes, segments)
    expect(polygon.length).toBeGreaterThanOrEqual(3)

    // 两个切口均距节点 6.5 m，整段铺面会是 2×50×7=700 m²
    const area = polygonArea(polygon)
    expect(area).toBeGreaterThan(40)
    expect(area).toBeLessThan(120)
    expect(area).toBeLessThan(2 * 50 * halfWidth * 2)
  })

  it('returns empty when the node has fewer than two connected segments', () => {
    const junction = makeNode('j', { x: 50, y: 50 }, ['s1'])
    const n1 = makeNode('n1', { x: 100, y: 50 })
    const s1 = makeSegment('s1', 'j', 'n1', { x: 50, y: 50 }, { x: 100, y: 50 })
    const nodes = new Map([junction, n1].map((n) => [n.id, n]))
    const segments = new Map([[s1.id, s1]])

    expect(recalculateBoundary('j', nodes, segments)).toEqual([])
  })
})

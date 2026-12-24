import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'
import { planSegmentNode } from '@/services/topologyHealingService'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import type { RoadNode, RoadSegment } from '@/types/road-network'

// 中途节点（SEGMENT 吸附）规划：落点投影、里程插值高程、端点 0.5m 门槛；
// 以及 updateNodeBoundary 只更新派生几何、不触发拓扑重建

function makeSegment(overrides: Partial<RoadSegment> = {}): RoadSegment {
  return {
    id: 's1',
    startNodeId: 'n1',
    endNodeId: 'n2',
    centerLine: [{ x: 0, y: 0 }, { x: 100, y: 0 }],
    profile: {
      id: 'p2',
      name: 'Two lane',
      lanes: [
        { id: 'l1', width: 3.5, type: 'CAR', direction: 'FORWARD' },
        { id: 'l2', width: 3.5, type: 'CAR', direction: 'BACKWARD' },
      ],
      median: { width: 0, type: 'NONE' },
      sidewalk: { leftWidth: 1.5, rightWidth: 1.5, hasCurb: true },
      totalWidth: 8,
    },
    elevation: { startZ: 0, endZ: 0, mode: 'GROUND' },
    isCurved: false,
    length: 100,
    ...overrides,
  }
}

function makeNode(id: string, x: number, y = 0): RoadNode {
  return {
    id,
    position: { x, y },
    elevation: 0,
    controlMode: 'NONE',
    connectedSegmentIds: [],
    polygonVertices: [],
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('planSegmentNode', () => {
  it('projects the click onto the host centerline and reports arc-length', () => {
    const plan = planSegmentNode(makeSegment(), { x: 30, y: 0 })
    expect(plan).not.toBeNull()
    expect(plan!.projection).toEqual({ x: 30, y: 0 })
    expect(plan!.arc).toBeCloseTo(30, 6)
    expect(plan!.length).toBeCloseTo(100, 6)
    expect(plan!.elevation).toBeCloseTo(0, 6)
  })

  it('snaps an off-line click back onto the segment', () => {
    const plan = planSegmentNode(makeSegment(), { x: 50, y: 5 })
    expect(plan).not.toBeNull()
    expect(plan!.projection).toEqual({ x: 50, y: 0 })
    expect(plan!.arc).toBeCloseTo(50, 6)
  })

  it('rejects placements closer than 0.5m to either endpoint', () => {
    expect(planSegmentNode(makeSegment(), { x: 0.2, y: 0 })).toBeNull()
    expect(planSegmentNode(makeSegment(), { x: 99.8, y: 0 })).toBeNull()
  })

  it('interpolates elevation linearly along the arc', () => {
    const sloped = makeSegment({ elevation: { startZ: 0, endZ: 10, mode: 'GROUND' } })
    const plan = planSegmentNode(sloped, { x: 30, y: 0 })
    expect(plan).not.toBeNull()
    expect(plan!.elevation).toBeCloseTo(3, 6)
  })

  it('returns null for degenerate centerlines', () => {
    expect(planSegmentNode(makeSegment({ centerLine: [{ x: 0, y: 0 }] }), { x: 0, y: 0 })).toBeNull()
  })
})

describe('roadNetworkStore.updateNodeBoundary', () => {
  it('replaces the boundary without bumping topologyVersion', () => {
    const store = useRoadNetworkStore()
    store.addNode(makeNode('n1', 0, 0))
    const versionBefore = store.topologyVersion
    const boundary = [{ x: -1, y: -1 }, { x: 1, y: -1 }, { x: 1, y: 1 }, { x: -1, y: 1 }]

    store.updateNodeBoundary('n1', boundary)

    expect(store.getNode('n1')?.polygonVertices).toEqual(boundary)
    // 边界只是几何缓存：不 bump 版本，避免 ThreeViewport 的 topologyVersion watcher 全量重建
    expect(store.topologyVersion).toBe(versionBefore)
  })

  it('clones incoming points so later mutation cannot leak into the store', () => {
    const store = useRoadNetworkStore()
    store.addNode(makeNode('n1', 0, 0))
    const boundary = [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 2 }]

    store.updateNodeBoundary('n1', boundary)
    boundary[0].x = 999

    expect(store.getNode('n1')?.polygonVertices[0]).toEqual({ x: 0, y: 0 })
    expect(store.getNode('n1')?.polygonVertices).not.toBe(boundary)
  })

  it('is a no-op for an unknown node id', () => {
    const store = useRoadNetworkStore()
    store.addNode(makeNode('n1', 0, 0))
    const versionBefore = store.topologyVersion

    expect(() => store.updateNodeBoundary('missing', [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }]))
      .not.toThrow()
    expect(store.nodes.size).toBe(1)
    expect(store.topologyVersion).toBe(versionBefore)
  })
})
import { describe, it, expect } from 'vitest'
import type { CrossSectionProfile, Point2D } from '@/types/road-network'
import { buildMarkingSpecs, buildMarkingGeometries, MARKING_WIDTH } from '@/utils/roadMarkings'

const TWO_LANE: CrossSectionProfile = {
  id: 'default-2lane',
  name: '默认双车道',
  lanes: [
    { id: 'l1', width: 3.5, type: 'CAR', direction: 'FORWARD' },
    { id: 'l2', width: 3.5, type: 'CAR', direction: 'BACKWARD' },
  ],
  median: { width: 0, type: 'NONE' },
  sidewalk: { leftWidth: 1.5, rightWidth: 1.5, hasCurb: true },
  totalWidth: 8,
}

const FOUR_LANE_MEDIAN: CrossSectionProfile = {
  id: 'arterial-4lane-bus',
  name: '四车道公交干道',
  lanes: [
    { id: 'l1', width: 3.5, type: 'BUS', direction: 'FORWARD' },
    { id: 'l2', width: 3.5, type: 'CAR', direction: 'FORWARD' },
    { id: 'l3', width: 3.5, type: 'CAR', direction: 'BACKWARD' },
    { id: 'l4', width: 3.5, type: 'BUS', direction: 'BACKWARD' },
  ],
  median: { width: 1.5, type: 'GRASS' },
  sidewalk: { leftWidth: 2, rightWidth: 2, hasCurb: true },
  totalWidth: 19.5,
}

const STRAIGHT_20M: Point2D[] = [
  { x: 0, y: 0 },
  { x: 20, y: 0 },
]

function offsets(specs: ReturnType<typeof buildMarkingSpecs>): number[] {
  return specs.map((s) => Number(s.offset.toFixed(3)))
}

describe('buildMarkingSpecs', () => {
  it('returns no markings when profile has no lanes', () => {
    const empty: CrossSectionProfile = { ...TWO_LANE, lanes: [] }
    expect(buildMarkingSpecs(empty)).toEqual([])
  })

  it('R05b offsets the lane block for unequal sidewalks and puts the median at the direction change', () => {
    const profile = { ...FOUR_LANE_MEDIAN, lanes: FOUR_LANE_MEDIAN.lanes.slice(1),
      sidewalk: {leftWidth: 2, rightWidth: 1, hasCurb: true}, totalWidth: 15 }
    expect(offsets(buildMarkingSpecs(profile))).toEqual([6.5, -5.5, 3, 1.5, -2])
  })

  it('places white edge lines at the lane block boundary', () => {
    const specs = buildMarkingSpecs(TWO_LANE)
    const edges = specs.filter((s) => s.kind === 'WHITE_SOLID')
    expect(edges).toHaveLength(2)
    expect(offsets(edges).sort((a, b) => a - b)).toEqual([-3.5, 3.5])
  })

  it('uses a double yellow line between opposing lanes when there is no median', () => {
    const yellow = buildMarkingSpecs(TWO_LANE).filter((s) => s.kind === 'YELLOW_SOLID')
    expect(offsets(yellow)).toEqual([0.09, -0.09])
  })

  it('draws dashed lines between same-direction lanes on both sides of the median', () => {
    const dashed = buildMarkingSpecs(FOUR_LANE_MEDIAN).filter((s) => s.kind === 'WHITE_DASHED')
    expect(offsets(dashed)).toEqual([4.25, -4.25])
  })

  it('places yellow lines on both median edges instead of a double line', () => {
    const specs = buildMarkingSpecs(FOUR_LANE_MEDIAN)
    const yellow = specs.filter((s) => s.kind === 'YELLOW_SOLID')
    expect(offsets(yellow)).toEqual([0.75, -0.75])
    // 隔离带占位把右侧车道整体右移：外缘应对称于 15.5m 宽的路幅
    const edges = specs.filter((s) => s.kind === 'WHITE_SOLID')
    expect(offsets(edges).sort((a, b) => a - b)).toEqual([-7.75, 7.75])
  })

  it('ignores median width when median type is NONE', () => {
    const profile: CrossSectionProfile = { ...TWO_LANE, median: { width: 1.5, type: 'NONE' } }
    const yellow = buildMarkingSpecs(profile).filter((s) => s.kind === 'YELLOW_SOLID')
    expect(offsets(yellow)).toEqual([0.09, -0.09])
  })
})

describe('buildMarkingGeometries', () => {
  it('U26 两端分别按来车方向画 30 米实线，反向端有横道，限速附带的白虚线不覆盖进口',()=>{
    const result = buildMarkingGeometries([{x:0,y:0},{x:100,y:0}],FOUR_LANE_MEDIAN,0,0,undefined,
      new Map([[2,'DASHED_WHITE']]),{start:true,end:false})
    const p = result.find(g=>g.kind==='WHITE_SOLID')!.geometry.getAttribute('position')
    const ranges = (side:number)=>Array.from({length:p.count},(_,i)=>i)
      .filter(i=>Math.abs(p.getZ(i)-side*4.25)<.1).map(i=>Number(p.getX(i).toFixed(2)))
    expect(ranges(-1)).toEqual([3.9,3.9,33.9,33.9])
    expect(ranges(1)).toEqual([69.1,69.1,99.1,99.1])
    const dash = result.find(g=>g.kind==='WHITE_DASHED')!.geometry.getAttribute('position')
    for(let i=0;i<dash.count;i++) {
      expect(dash.getX(i)).toBeGreaterThanOrEqual(3)
      if (dash.getZ(i)<0) expect(dash.getX(i)).toBeGreaterThan(33.9)
      else expect(dash.getX(i)).toBeLessThan(69.1)
    }
    result.forEach(g=>g.geometry.dispose())
  })

  it('U26 短段实线截到切口，手动擦除不回填，反向仍保留虚线',()=>{
    for(const erase of [false,true]) {
      const result = buildMarkingGeometries(STRAIGHT_20M,FOUR_LANE_MEDIAN,0,0,undefined,
        erase ? new Map([[0,'NONE']]) : undefined,{end:false})
      const solid = result.find(g=>g.kind==='WHITE_SOLID')!.geometry.getAttribute('position')
      expect(solid.count).toBe(erase ? 8 : 12)
      const dash = result.find(g=>g.kind==='WHITE_DASHED')!.geometry.getAttribute('position')
      for(let i=0;i<dash.count;i++) expect(dash.getZ(i)).toBeLessThan(0)
      result.forEach(g=>g.geometry.dispose())
    }
  })
  it('G02 keeps dash endpoints on the original grade, including an uneven bend', () => {
    const line = [{ x:0, y:0 }, { x:10, y:0 }, { x:10, y:30 }]
    const geometries = buildMarkingGeometries(line, FOUR_LANE_MEDIAN, {startZ:2, endZ:-2}, .03)
    const p = geometries.find(g => g.kind === 'WHITE_DASHED')!.geometry.getAttribute('position')
    // First dash 0–3, second dash 9–12 crosses the vertex at 10 m.
    for (const [i, arc] of [0,3,9,10,12].entries()) {
      for (const side of [0,1]) expect(p.getY(2*i+side)).toBeCloseTo(2.03 - arc * .1, 5)
    }
    for (const g of geometries) g.geometry.dispose()
  })

  it('returns no geometry for a degenerate center line', () => {
    expect(buildMarkingGeometries([], TWO_LANE, 0)).toEqual([])
    expect(buildMarkingGeometries([{ x: 0, y: 0 }], TWO_LANE, 0)).toEqual([])
  })

  it('merges each marking kind into a single geometry', () => {
    const result = buildMarkingGeometries(STRAIGHT_20M, TWO_LANE, 0)
    const kinds = result.map((r) => r.kind).sort()
    expect(kinds).toEqual(['WHITE_SOLID', 'YELLOW_SOLID'])
  })

  it('produces two vertices per center-line point per line side', () => {
    const solid = buildMarkingGeometries(STRAIGHT_20M, TWO_LANE, 0)
      .find((r) => r.kind === 'WHITE_SOLID')!
    // 左右两条外缘线 × 两个端点 × 标线两侧 = 8 个顶点
    expect(solid.geometry.getAttribute('position').count).toBe(8)
    expect(solid.geometry.getIndex()!.count).toBe(12)
  })

  it('splits dashed lines into periodic sections along the center line', () => {
    const dashed = buildMarkingGeometries(STRAIGHT_20M, FOUR_LANE_MEDIAN, 0)
      .find((r) => r.kind === 'WHITE_DASHED')!
    // 左右各一条虚线，20m 上按 3m 线 + 6m 间隔切成 0-3 / 9-12 / 18-20
    // 每段 2 端点 × 2 侧 = 4 顶点，共 3 段 × 2 条 = 24 顶点
    expect(dashed.geometry.getAttribute('position').count).toBe(24)
  })

  it('keeps marking ribbons inside the lane block and near the given elevation', () => {
    const geometries = buildMarkingGeometries(STRAIGHT_20M, TWO_LANE, 1.5)
    for (const { geometry } of geometries) {
      const pos = geometry.getAttribute('position')
      for (let i = 0; i < pos.count; i++) {
        expect(pos.getY(i)).toBeCloseTo(1.5, 6)
        expect(Math.abs(pos.getZ(i))).toBeLessThanOrEqual(3.5 + MARKING_WIDTH)
      }
    }
  })
})

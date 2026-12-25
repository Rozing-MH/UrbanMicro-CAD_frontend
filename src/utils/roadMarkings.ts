import { roadSections, cutAt, sectionInterval, type RoadSection, type RoadPath } from '@/services/roadElevation'
import * as THREE from 'three'
import { laneLayout } from './roadProfiles'
import type { CrossSectionProfile, Point2D } from '@/types/road-network'

/**
 * 由断面配置推导默认车道标线。
 * 标线只依赖 profile，不写入 store，属于渲染层派生数据。
 */
export type MarkingKind = 'WHITE_SOLID' | 'WHITE_DASHED' | 'YELLOW_SOLID'

export interface MarkingSpec {
  /** 相对中心线的横向偏移，正值为左侧法向 */
  offset: number
  kind: MarkingKind
  /** 正偏移侧边界由哪条车道覆盖。负侧外缘、隔离带另一侧独立保留。 */
  laneIndex?: number
}

/** 标线宽度（米） */
export const MARKING_WIDTH = 0.15
/** 双黄线两条线之间的间隙（米） */
const DOUBLE_LINE_GAP = 0.18
/** 白虚线线段长度 / 间隔（米） */
const DASH_LENGTH = 3
const DASH_GAP = 6

/**
 * 断面 → 标线布局：
 * - 路幅外缘：白色实线
 * - 同向车道之间：白色虚线
 * - 对向车道之间：无隔离带时双黄线；有隔离带时在隔离带两侧各一条黄实线
 */
export function buildMarkingSpecs(profile: CrossSectionProfile): MarkingSpec[] {
  const lanes = profile.lanes ?? []
  if (lanes.length === 0) return []

  const { start, end, medianIndex, medianWidth, centers } = laneLayout(profile)
  const specs: MarkingSpec[] = [
    { offset: start, kind: 'WHITE_SOLID' },
    { offset: end, kind: 'WHITE_SOLID', laneIndex: lanes.length - 1 },
  ]

  for (let i = 0; i < lanes.length - 1; i++) {
    const cursor = centers[i] + lanes[i].width / 2
    const directionChanges = lanes[i].direction !== lanes[i + 1].direction
    if (!directionChanges && i + 1 !== medianIndex) {
      specs.push({ offset: cursor, kind: 'WHITE_DASHED', laneIndex: i })
      continue
    }
    if (i + 1 === medianIndex) {
      specs.push({ offset: cursor, kind: 'YELLOW_SOLID', laneIndex: i })
      specs.push({ offset: cursor + medianWidth, kind: 'YELLOW_SOLID' })
      continue
    }
    specs.push({ offset: cursor - DOUBLE_LINE_GAP / 2, kind: 'YELLOW_SOLID', laneIndex: i })
    specs.push({ offset: cursor + DOUBLE_LINE_GAP / 2, kind: 'YELLOW_SOLID', laneIndex: i })
  }
  return specs
}

interface RibbonBuffers {
  positions: number[]
  indices: number[]
}

function appendRibbon(buffers: RibbonBuffers, sections: RoadSection[], offset: number, lift: number): void {
  const base = buffers.positions.length / 3
  const left = offset + MARKING_WIDTH / 2
  const right = offset - MARKING_WIDTH / 2
  sections.forEach(({ x, y, z, nx, ny }, i) => {
    buffers.positions.push(
      x + nx * left, z + lift, y + ny * left,
      x + nx * right, z + lift, y + ny * right,
    )
    if (i === 0) return
    const a = base + (i - 1) * 2
    buffers.indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3)
  })
}

function splitDashes(sections: RoadSection[]): RoadSection[][] {
  const total = sections[sections.length - 1].arc
  const dashes: RoadSection[][] = []
  for (let start = 0; start < total; start += DASH_LENGTH + DASH_GAP) {
    const end = Math.min(start + DASH_LENGTH, total)
    if (end - start < 0.3) break
    const dash = [cutAt(sections, start)]
    for (let i = sectionInterval(sections, start) + 1; sections[i].arc < end; i++) dash.push(sections[i])
    dash.push(cutAt(sections, end))
    dashes.push(dash)
  }
  return dashes
}

/**
 * 构建单条路段的标线几何。同一种颜色/线型的标线合并为一个 geometry，
 * 由渲染层负责材质与生命周期。
 */
export function buildMarkingGeometries(
  centerLine: Point2D[],
  profile: CrossSectionProfile,
  elevation: RoadPath['elevation'] | number = 0,
  lift = 0,
  clipped?: RoadSection[],
  overrides?: ReadonlySet<number>,
): { kind: MarkingKind; geometry: THREE.BufferGeometry }[] {
  if (centerLine.length < 2) return []

  const sections = clipped ?? roadSections(centerLine, typeof elevation === 'number' ? { startZ: elevation, endZ: elevation } : elevation)
  const { start, medianWidth, medianIndex, centers } = laneLayout(profile)
  const medianCenter = medianWidth ? centers[medianIndex] - (profile.lanes[medianIndex].width + medianWidth)/2 : 0
  let dashes: RoadSection[][] | undefined
  const buffersByKind = new Map<MarkingKind, RibbonBuffers>()
  for (const spec of buildMarkingSpecs(profile)) {
    if (spec.laneIndex !== undefined && overrides?.has(spec.laneIndex)) continue
    const buffers = buffersByKind.get(spec.kind) ?? { positions: [], indices: [] }
    if (spec.kind === 'WHITE_DASHED') {
      dashes ??= splitDashes(sections)
      for (const dash of dashes) appendRibbon(buffers, dash, spec.offset, lift)
    } else {
      // 外缘与隔离带标线向车道内缩半线宽，整条色带留在车行道上。
      let inset = 0
      if (spec.kind === 'WHITE_SOLID') inset = spec.offset === start ? 1 : -1
      else if (medianWidth) inset = Math.sign(spec.offset - medianCenter)
      appendRibbon(buffers, sections, spec.offset + inset * MARKING_WIDTH/2, lift)
    }
    buffersByKind.set(spec.kind, buffers)
  }

  const geometries: { kind: MarkingKind; geometry: THREE.BufferGeometry }[] = []
  for (const [kind, buffers] of buffersByKind) {
    if (buffers.indices.length === 0) continue
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(buffers.positions, 3))
    geometry.setIndex(buffers.indices)
    geometry.computeVertexNormals()
    geometries.push({ kind, geometry })
  }
  return geometries
}

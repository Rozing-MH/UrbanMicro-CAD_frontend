import { roadSections, cutAt, sectionInterval, type RoadSection, type RoadPath } from '@/services/roadElevation'
import * as THREE from 'three'
import { laneLayout } from './roadProfiles'
import { APPROACH_SOLID_LENGTH, crosswalkDepth, stopEdges } from '@/services/crosswalks'
import type { LaneMarkingType } from '@/types/traffic-rule'
import type { CrossSectionProfile, Point2D } from '@/types/road-network'

/**
 * 由断面配置推导默认车道标线。
 * 标线只依赖 profile，不写入 store，属于渲染层派生数据。
 */
export type MarkingKind = 'WHITE_SOLID' | 'WHITE_DASHED' | 'YELLOW_SOLID'

export interface MarkingSpec {
  /** 相对中心线的横向偏移，正值为右侧法向 */
  offset: number
  kind: MarkingKind
  /** 沿车道索引递增方向的边界由哪条车道覆盖。 */
  laneIndex?: number
}

/** 标线宽度（米） */
export const MARKING_WIDTH = 0.15
/** 双黄线两条线之间的间隙（米） */
const DOUBLE_LINE_GAP = 0.18
/** 白虚线线段长度 / 间隔（米） */
export const DASH_LENGTH = 3
export const DASH_GAP = 6

/**
 * 断面 → 标线布局：
 * - 路幅外缘：白色实线
 * - 同向车道之间：白色虚线
 * - 对向车道之间：无隔离带时双黄线；有隔离带时在隔离带两侧各一条黄实线
 */
export function buildMarkingSpecs(profile: CrossSectionProfile): MarkingSpec[] {
  const lanes = profile.lanes ?? []
  if (lanes.length === 0) return []

  const { start, end, medianIndex, medianWidth, centers, order } = laneLayout(profile)
  const specs: MarkingSpec[] = [
    { offset: order > 0 ? start : end, kind: 'WHITE_SOLID' },
    { offset: order > 0 ? end : start, kind: 'WHITE_SOLID', laneIndex: lanes.length - 1 },
  ]

  for (let i = 0; i < lanes.length - 1; i++) {
    const cursor = centers[i] + order * lanes[i].width / 2
    const directionChanges = lanes[i].direction !== lanes[i + 1].direction
    if (!directionChanges && i + 1 !== medianIndex) {
      specs.push({ offset: cursor, kind: 'WHITE_DASHED', laneIndex: i })
      continue
    }
    if (i + 1 === medianIndex) {
      specs.push({ offset: cursor, kind: 'YELLOW_SOLID', laneIndex: i })
      specs.push({ offset: cursor + order * medianWidth, kind: 'YELLOW_SOLID' })
      continue
    }
    specs.push({ offset: cursor - order * DOUBLE_LINE_GAP / 2, kind: 'YELLOW_SOLID', laneIndex: i })
    specs.push({ offset: cursor + order * DOUBLE_LINE_GAP / 2, kind: 'YELLOW_SOLID', laneIndex: i })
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

function splitDashes(sections: RoadSection[], from: number, total: number): RoadSection[][] {
  const dashes: RoadSection[][] = []
  for (let start = from; start < total; start += DASH_LENGTH + DASH_GAP) {
    const end = Math.min(start + DASH_LENGTH, total)
    if (end - start < 0.3) break
    const dash = [cutAt(sections, start)]
    for (let i = sectionInterval(sections, start) + 1; sections[i].arc < end; i++) dash.push(sections[i])
    dash.push(cutAt(sections, end))
    dashes.push(dash)
  }
  return dashes
}

/** 同向白线统一走几何，修改限速产生的默认白虚线也保留进口实线。 */
export function isWhiteDivider(profile:CrossSectionProfile, index:number, type:LaneMarkingType) {
  return (type==='SOLID_WHITE' || type==='DASHED_WHITE') &&
    profile.lanes[index+1]?.direction===profile.lanes[index].direction &&
    laneLayout(profile).medianIndex!==index+1
}

// undefined 为无信控，布尔值表示该端有信控且是否有横道。
interface SignalEnds { start?:boolean; end?:boolean }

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
  overrides?: ReadonlyMap<number,LaneMarkingType>,
  signals: SignalEnds = {},
): { kind: MarkingKind; geometry: THREE.BufferGeometry }[] {
  if (centerLine.length < 2) return []

  const sections = clipped ?? roadSections(centerLine, typeof elevation === 'number' ? { startZ: elevation, endZ: elevation } : elevation)
  const { start, medianWidth, medianCenter } = laneLayout(profile)
  const length = sections.at(-1)!.arc
  const buffersByKind = new Map<MarkingKind, RibbonBuffers>()
  function buffer(kind:MarkingKind) {
    const data = buffersByKind.get(kind) ?? { positions: [], indices: [] }
    buffersByKind.set(kind,data)
    return data
  }
  for (const spec of buildMarkingSpecs(profile)) {
    const index = spec.laneIndex
    const type = index===undefined ? undefined : overrides?.get(index)
    if (type && (spec.kind!=='WHITE_DASHED' || (type!=='SOLID_WHITE' && type!=='DASHED_WHITE'))) continue
    if (spec.kind === 'WHITE_DASHED' && index!==undefined) {
      const direction = profile.lanes[index].direction
      const a = signals.start!==undefined && direction!=='FORWARD' && stopEdges(length,signals.start)
      const b = signals.end!==undefined && direction!=='BACKWARD' && stopEdges(length,signals.end)
      const lo = a ? a.far : signals.start ? crosswalkDepth(length) : 0
      const hi = length-(b ? b.far : signals.end ? crosswalkDepth(length) : 0)
      const from = lo+(a ? APPROACH_SOLID_LENGTH : 0)
      const to = hi-(b ? APPROACH_SOLID_LENGTH : 0)
      function solid(x:number,y:number) {
        if (y<=x) return
        const slice = [cutAt(sections,x),...sections.filter(s=>s.arc>x && s.arc<y),cutAt(sections,y)]
        appendRibbon(buffer('WHITE_SOLID'),slice,spec.offset,lift)
      }
      if (type==='SOLID_WHITE' || from>=to) solid(lo,hi)
      else {
        solid(lo,from)
        solid(to,hi)
        // 首尾留白，避免第一划虚线紧贴实线，使视觉禁变道区多出一划。
        const dashes = splitDashes(sections,from+(a ? DASH_GAP/2 : 0),to-(b ? DASH_GAP/2 : 0))
        for (const dash of dashes) appendRibbon(buffer(spec.kind),dash,spec.offset,lift)
      }
    } else {
      // 外缘与隔离带标线向车道内缩半线宽，整条色带留在车行道上。
      let inset = 0
      if (spec.kind === 'WHITE_SOLID') inset = spec.offset === start ? 1 : -1
      else if (medianWidth) inset = Math.sign(spec.offset - medianCenter)
      appendRibbon(buffer(spec.kind), sections, spec.offset + inset * MARKING_WIDTH/2, lift)
    }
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

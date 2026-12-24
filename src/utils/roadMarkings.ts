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
    { offset: end, kind: 'WHITE_SOLID' },
  ]

  for (let i = 0; i < lanes.length - 1; i++) {
    const cursor = centers[i] + lanes[i].width / 2
    const directionChanges = lanes[i].direction !== lanes[i + 1].direction
    if (!directionChanges && i + 1 !== medianIndex) {
      specs.push({ offset: cursor, kind: 'WHITE_DASHED' })
      continue
    }
    if (i + 1 === medianIndex) {
      specs.push({ offset: cursor, kind: 'YELLOW_SOLID' })
      specs.push({ offset: cursor + medianWidth, kind: 'YELLOW_SOLID' })
      continue
    }
    specs.push({ offset: cursor - DOUBLE_LINE_GAP / 2, kind: 'YELLOW_SOLID' })
    specs.push({ offset: cursor + DOUBLE_LINE_GAP / 2, kind: 'YELLOW_SOLID' })
  }
  return specs
}

interface RibbonBuffers {
  positions: number[]
  indices: number[]
}

function computeUnitNormals(points: Point2D[]): Point2D[] {
  return points.map((point, i) => {
    const prev = points[Math.max(0, i - 1)]
    const next = points[Math.min(points.length - 1, i + 1)]
    const dx = next.x - prev.x
    const dy = next.y - prev.y
    const len = Math.hypot(dx, dy)
    if (len < 1e-9) return { x: 0, y: 1 }
    return { x: -dy / len, y: dx / len }
  })
}

/** 把一条折线按横向偏移扩展成带宽度的三角带，追加到共享缓冲区 */
function appendRibbon(
  buffers: RibbonBuffers,
  points: Point2D[],
  offset: number,
  elevation: number,
): void {
  if (points.length < 2) return
  const base = buffers.positions.length / 3
  const halfMark = MARKING_WIDTH / 2
  const normals = computeUnitNormals(points)

  for (let i = 0; i < points.length; i++) {
    const point = points[i]
    const normal = normals[i]
    buffers.positions.push(
      point.x + normal.x * (offset + halfMark), elevation, point.y + normal.y * (offset + halfMark),
      point.x + normal.x * (offset - halfMark), elevation, point.y + normal.y * (offset - halfMark),
    )
    if (i < points.length - 1) {
      const left = base + i * 2
      const right = left + 1
      const nextLeft = left + 2
      const nextRight = left + 3
      buffers.indices.push(left, nextLeft, right, right, nextLeft, nextRight)
    }
  }
}

function buildUpNormals(vertexCount: number): Float32Array {
  const normals = new Float32Array(vertexCount * 3)
  for (let i = 0; i < vertexCount; i++) normals[i * 3 + 1] = 1
  return normals
}

function cumulativeLengths(points: Point2D[]): number[] {
  const lengths = [0]
  for (let i = 1; i < points.length; i++) {
    lengths.push(lengths[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y))
  }
  return lengths
}

/** 在折线上按弧长取点（超出范围夹紧到端点） */
function pointAtDistance(points: Point2D[], lengths: number[], distance: number): Point2D {
  const total = lengths[lengths.length - 1]
  if (distance <= 0) return { ...points[0] }
  if (distance >= total) return { ...points[points.length - 1] }

  for (let i = 1; i < points.length; i++) {
    if (lengths[i] < distance) continue
    const span = lengths[i] - lengths[i - 1]
    const t = span > 1e-9 ? (distance - lengths[i - 1]) / span : 0
    return {
      x: points[i - 1].x + (points[i].x - points[i - 1].x) * t,
      y: points[i - 1].y + (points[i].y - points[i - 1].y) * t,
    }
  }
  return { ...points[points.length - 1] }
}

function extractSlice(
  points: Point2D[],
  lengths: number[],
  start: number,
  end: number,
): Point2D[] {
  const slice = [pointAtDistance(points, lengths, start)]
  for (let i = 0; i < points.length; i++) {
    if (lengths[i] > start + 1e-6 && lengths[i] < end - 1e-6) slice.push({ ...points[i] })
  }
  slice.push(pointAtDistance(points, lengths, end))
  return slice.length >= 2 ? slice : []
}

function splitDashes(points: Point2D[]): Point2D[][] {
  const lengths = cumulativeLengths(points)
  const total = lengths[lengths.length - 1]
  const sections: Point2D[][] = []
  const stride = DASH_LENGTH + DASH_GAP
  for (let start = 0; start < total - 0.1; start += stride) {
    const end = Math.min(start + DASH_LENGTH, total)
    if (end - start < 0.3) continue
    sections.push(extractSlice(points, lengths, start, end))
  }
  return sections
}

/**
 * 构建单条路段的标线几何。同一种颜色/线型的标线合并为一个 geometry，
 * 由渲染层负责材质与生命周期。
 */
export function buildMarkingGeometries(
  centerLine: Point2D[],
  profile: CrossSectionProfile,
  elevation: number,
): { kind: MarkingKind; geometry: THREE.BufferGeometry }[] {
  if (centerLine.length < 2) return []

  const buffersByKind = new Map<MarkingKind, RibbonBuffers>()
  for (const spec of buildMarkingSpecs(profile)) {
    const buffers = buffersByKind.get(spec.kind) ?? { positions: [], indices: [] }
    const sections = spec.kind === 'WHITE_DASHED' ? splitDashes(centerLine) : [centerLine]
    for (const section of sections) appendRibbon(buffers, section, spec.offset, elevation)
    buffersByKind.set(spec.kind, buffers)
  }

  const geometries: { kind: MarkingKind; geometry: THREE.BufferGeometry }[] = []
  for (const [kind, buffers] of buffersByKind) {
    if (buffers.indices.length === 0) continue
    const geometry = new THREE.BufferGeometry()
    const vertexCount = buffers.positions.length / 3
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(buffers.positions, 3))
    geometry.setAttribute('normal', new THREE.BufferAttribute(buildUpNormals(vertexCount), 3))
    geometry.setIndex(buffers.indices)
    geometries.push({ kind, geometry })
  }
  return geometries
}

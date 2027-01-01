import { roadEditing, slopeLimit } from './roadEditing'
import type {
  CrossSectionProfile,
  ElevationMode,
  ElevationProfile,
  Point2D,
  RoadNode,
  RoadSegment,
} from '@/types/road-network'
import { distance, polylineLength, projectTOnSegment } from '@/services/polylineGeometry'
import { elevationAtArc, elevationAtPoint, sameElevation, ELEVATION_EPS, type RoadPath } from './roadElevation'

// ============================================================
// 画路交互纯函数（无 Vue / Three.js 依赖）
// 覆盖：点击-拖拽判定、吸附优先级与滞回、坡度步进、路段有效性
// ============================================================

/** 位移小于该像素值视为“点击”，否则视为“拖拽” */
export const CLICK_MAX_MOVE_PX = 4
/** 点击的时间上限（毫秒），超时视为拖拽 */
export const CLICK_MAX_DURATION_MS = 350
/** 吸附进入半径（像素） */
export const SNAP_ENTER_PX = 12
/** 吸附释放半径（像素，滞回避免抖动） */
export const SNAP_RELEASE_PX = 18
/** PageUp/PageDown 粗调步进（米） */
export const ELEVATION_STEP_COARSE = 1
/** Shift + PageUp/PageDown 精调步进（米） */
export const ELEVATION_STEP_FINE = 0.1
/** 滚轮粗调步进（米） */
export const ELEVATION_WHEEL_COARSE = 0.5
/** Shift + 滚轮精调步进（米） */
export const ELEVATION_WHEEL_FINE = 0.05

export type DrawSnapKind = 'NODE' | 'SEGMENT' | 'GRID' | 'FREE'
export type PointerGesture = 'CLICK' | 'DRAG'

export interface DrawSnapTarget {
  kind: DrawSnapKind
  point: Point2D
  /** 匝道吸附的实际高程，离开目标后仍按原落笔平面绘制。 */
  elevation?: number
  nodeId?: string
  segmentId?: string
  /** 光标到吸附点的像素距离 */
  distancePx: number
}

export const SNAP_KIND_LABEL: Record<DrawSnapKind, string> = {
  NODE: '节点',
  SEGMENT: '分段 · 将在路中接入',
  GRID: '网格十字',
  FREE: '地面落点',
}

export interface PointerSample {
  x: number
  y: number
  time: number
}

/**
 * 点击 / 拖拽判定：位移 < 4px 且时长 < 350ms 视为点击。
 * 主模式（点击—移动—点击）中拖拽只用于相机操作，不生成道路。
 */
export function classifyPointerGesture(down: PointerSample, up: PointerSample): PointerGesture {
  const dx = up.x - down.x
  const dy = up.y - down.y
  const moved = Math.sqrt(dx * dx + dy * dy)
  if (moved >= CLICK_MAX_MOVE_PX) return 'DRAG'
  const duration = up.time - down.time
  if (duration > CLICK_MAX_DURATION_MS) return 'DRAG'
  return 'CLICK'
}

// ============================================================
// 吸附解析
// ============================================================

export interface ResolveDrawSnapInput {
  raw: Point2D
  /** 当前落笔平面的高程，默认地面。 */
  elevation?: number
  nodes: Map<string, RoadNode>
  segments: Map<string, RoadSegment>
  /** 视口投影为 CSS 像素坐标，depth 为透视投影的齐次 w。 */
  project: (point: Point2D, z?: number) => Point2D & { depth: number }
  rampSnap?: boolean
  roadEnabled: boolean
  gridEnabled: boolean
  gridSize: number
  /** Alt 按下：禁用节点/分段/网格吸附，只保留自由落点 */
  disableSnap: boolean
  /** 上一次吸附目标，用于滞回 */
  previous: DrawSnapTarget | null
}

// 折线几何原语统一来自 polylineGeometry，此处 re-export 保持既有调用方与测试的导入路径
export { distance, polylineLength, projectOnPolyline, projectOnSegment } from '@/services/polylineGeometry'

/**
 * 吸附优先级：现有节点 → 既有分段最近点 → 网格交点 → 自由地形。
 * 同类候选按距离最近优先；12px 进入 / 18px 释放形成滞回。
 */
export function resolveDrawSnap(input: ResolveDrawSnapInput): DrawSnapTarget {
  const free: DrawSnapTarget = { kind: 'FREE', point: input.raw, distancePx: 0 }
  if (input.disableSnap) return free

  const screen = input.project(input.raw)
  const plane = input.elevation ?? 0
  const ramp = input.rampSnap
  const previous = input.previous
  let best: DrawSnapTarget | null = null
  if (input.roadEnabled) {
    // 节点始终优先，沿道路滑动到端点时可从分段切换到节点。
    for (const node of input.nodes.values()) {
      if (!ramp && !sameElevation(node.elevation, plane)) continue
      const p = input.project(node.position, node.elevation)
      if (p.depth <= 0) continue
      const distancePx = distance(p, screen)
      const radius = node.id === previous?.nodeId ? SNAP_RELEASE_PX : SNAP_ENTER_PX
      if (distancePx <= radius && (!best || distancePx < best.distancePx ||
        (distancePx === best.distancePx && sameElevation(node.elevation,plane) && !sameElevation(best.elevation ?? plane,plane)))) {
        best = { kind: 'NODE', point: { ...node.position }, nodeId: node.id, distancePx,
          elevation: ramp ? node.elevation : undefined }
      }
    }
    if (best) return best

    for (const seg of input.segments.values()) {
      const radius = seg.id === previous?.segmentId ? SNAP_RELEASE_PX : SNAP_ENTER_PX
      const points = seg.centerLine
      if (points.length < 2) continue
      const graded = ramp && seg.elevation.startZ !== seg.elevation.endZ
      const length = graded ? polylineLength(points) : 0
      let arc = 0
      let height = ramp ? seg.elevation.startZ : plane
      let next = input.project(points[0], height)
      for (let i = 1; i < points.length; i++) {
        let start = next
        let az = height
        if (graded) {
          arc += distance(points[i-1], points[i])
          height = elevationAtArc(seg.elevation, arc, length)
        }
        let bz = height
        next = input.project(points[i], bz)
        let end = next
        let a = points[i - 1], b = points[i]
        // 放大后长路的一端可能位于相机后方，裁掉负深度部分再做透视投影。
        const near = 1e-3
        if (start.depth < near && end.depth < near) continue
        if (start.depth < near || end.depth < near) {
          const ratio = (near - start.depth) / (end.depth - start.depth)
          const clipped = { x: a.x + (b.x - a.x) * ratio, y: a.y + (b.y - a.y) * ratio }
          const z = az + (bz-az)*ratio
          if (start.depth < near) {
            a = clipped
            az = z
            start = input.project(a,z)
          } else {
            b = clipped
            bz = z
            end = input.project(b,z)
          }
        }
        const t = projectTOnSegment(screen, start, end)
        const nearest = {
          x: start.x + (end.x - start.x) * t,
          y: start.y + (end.y - start.y) * t,
        }
        const distancePx = distance(screen, nearest)
        if (distancePx > radius || (best && best.distancePx <= distancePx)) continue
        // 屏幕线段比例经透视校正后才能回到中心线的世界坐标。
        const u = t * start.depth / ((1 - t) * end.depth + t * start.depth)
        const point = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u }
        if (!ramp && !sameElevation(elevationAtPoint(seg, point), plane)) continue
        best = { kind: 'SEGMENT', point, segmentId: seg.id, distancePx,
          elevation: ramp ? az+(bz-az)*u : undefined }
      }
    }
    if (best) return best
  }
  if (input.gridEnabled && input.gridSize > 0) {
    // 原点附近的负数会舍入为 -0，保存为 JSON 后变成 0。落点统一为正零。
    const grid = (value: number) => Math.round(value / input.gridSize) * input.gridSize + 0
    const point = {
      x: grid(input.raw.x),
      y: grid(input.raw.y),
    }
    const distancePx = distance(input.project(point), screen)
    if (distancePx <= SNAP_ENTER_PX) return { kind: 'GRID', point, distancePx }
  }
  return free
}

/** 共线区间两端的高差严格同号才是上下分层，接触或穿过对方仍拒绝。 */
export function overlapsRoad(path: RoadPath, segments: Iterable<RoadSegment>): boolean {
  for (const other of segments) {
    for (let i = 1; i < path.centerLine.length; i++) {
      if (overlapsPiece(path, path.centerLine[i - 1], path.centerLine[i], other)) return true
    }
  }
  return false
}

function overlapsPiece(path: RoadPath, start: Point2D, end: Point2D, other: RoadSegment): boolean {
  const dx = end.x - start.x, dy = end.y - start.y
  const length = Math.hypot(dx, dy)
  if (!length) return false
  const epsilon = 1e-5
  const offLine = (p: Point2D) => Math.abs(dx * (p.y - start.y) - dy * (p.x - start.x)) > epsilon * length
  const along = (p: Point2D) => (dx * (p.x - start.x) + dy * (p.y - start.y)) / length
  const gap = (s: number) => {
    const p = { x: start.x + dx * s / length, y: start.y + dy * s / length }
    return elevationAtPoint(path, p) - elevationAtPoint(other, p)
  }
  const { centerLine } = other
  for (let i = 1; i < centerLine.length; i++) {
    const a = centerLine[i - 1], b = centerLine[i]
    if (offLine(a) || offLine(b)) continue
    const u = along(a), v = along(b)
    const low = Math.max(0, Math.min(u, v)), high = Math.min(length, Math.max(u, v))
    if (high - low <= epsilon) continue
    const from = gap(low), to = gap(high)
    if (Math.min(from, to) <= ELEVATION_EPS && Math.max(from, to) >= -ELEVATION_EPS) return true
  }
  return false
}

// ============================================================
// 高程步进与坡度
// ============================================================

/** 从地面接入高架或隧道时使用对应的纵坡限制，不改变工具的落笔平面。 */
export function rampElevationMode(mode: ElevationMode, start: number, end: number, settings = roadEditing): ElevationMode {
  if (mode !== 'GROUND') return mode
  if (Math.max(start,end) >= settings.bridgeMinClearance) return 'BRIDGE'
  if (Math.min(start,end) <= -settings.tunnelMinCover) return 'TUNNEL'
  return mode
}

/**
 * 调整终点高程并夹紧到该模式的允许范围：
 * GROUND 仅允许在预设范围内微调；BRIDGE 不低于最小净空；TUNNEL 不浅于覆土厚度。
 */
export function adjustElevation(current: number, mode: ElevationMode, delta: number): number {
  // 连续 0.1 m / 0.05 m 步进不把浮点尾差写入工程。
  const next = Number((current + delta).toFixed(9))
  switch (mode) {
    case 'GROUND':
      return clamp(next, -roadEditing.groundMaxOffset, roadEditing.groundMaxOffset)
    case 'BRIDGE':
      return Math.max(roadEditing.bridgeMinClearance, next)
    case 'TUNNEL':
      return Math.min(-roadEditing.tunnelMinCover, next)
    case 'ANARCHY':
      return next
    default:
      return next
  }
}

/** 沿路径坡度百分比（高差 / 水平长度） */
export function slopePercent(startZ: number, endZ: number, length: number): number {
  if (length < 0.01) return 0
  return Math.abs((endZ - startZ) / length) * 100
}

export function slopeWarning(slopePct: number, limit: number): string | null {
  return slopePct > limit + 1e-6 ? `坡度超限（${slopePct.toFixed(1)}% > ${limit}%）` : null
}

// ============================================================
// 路段有效性
// ============================================================

export interface SegmentValidationInput {
  /** 绘制中心线（含中间控制点） */
  centerLine: Point2D[]
  length: number
  slopePct: number
  slopeLimit: number
  allowSteep: boolean
}

export interface SegmentValidation {
  valid: boolean
  reason: string | null
}

/**
 * 校验顺序：过短 → 坡度 → 折线自相交。
 *
 * 与既有道路交叉是合法的：交叉点由拓扑愈合自动打断并生成路口（FR1.5）。
 * 只有绘制折线**自身**非相邻线段相交（如 8 字形手绘）才拒绝。
 */
export function validateSegment(input: SegmentValidationInput): SegmentValidation {
  if (input.centerLine.length < 2 || !Number.isFinite(input.length) || !Number.isFinite(input.slopePct)) {
    return { valid: false, reason: '道路长度或高程无效' }
  }
  if (input.length < roadEditing.minSegmentLength - 1e-6) {
    return { valid: false, reason: `过短（需 ≥ ${roadEditing.minSegmentLength}m）` }
  }
  const warning = slopeWarning(input.slopePct, input.slopeLimit)
  if (!input.allowSteep && warning) return { valid: false, reason: warning }
  if (polylineSelfIntersects(input.centerLine)) {
    return { valid: false, reason: '自相交：路段不能与自身交叉' }
  }
  return { valid: true, reason: null }
}

/** 画路预览、直接提交和连接工具按相同的实际中心线判断，不能使用缓存长度。 */
export function inspectDrawPath(centerLine: Point2D[], { startZ, endZ, mode }: ElevationProfile) {
  const length = polylineLength(centerLine)
  const slope = slopePercent(startZ, endZ, length)
  const limit = slopeLimit(mode)
  const validation = validateSegment({
    centerLine, length, slopePct: slope, slopeLimit: limit, allowSteep: mode === 'ANARCHY',
  })
  return { length, slope, limit, reason: validation.reason }
}

/** 非相邻段相交、相触，以及相邻段沿原路折返都会产生无效路面。 */
export function polylineSelfIntersects(centerLine: Point2D[], closed=false): boolean {
  if (closed && centerLine.length) centerLine=[...centerLine,centerLine[0]]
  const segmentCount = centerLine.length - 1
  for (let i = 0; i < segmentCount; i++) {
    const a = centerLine[i], b = centerLine[i + 1]
    if (distance(a, b) < 1e-6) return true
    if (i > 0) {
      const before = centerLine[i - 1]
      const dx = a.x - before.x, dy = a.y - before.y
      if (Math.abs(dx * (b.y - a.y) - dy * (b.x - a.x)) < 1e-9 &&
          dx * (b.x - a.x) + dy * (b.y - a.y) < 0) return true
    }
    for (let j = i + 2; j < segmentCount; j++) {
      if (closed && !i && j===segmentCount-1) continue
      if (segmentsCross(centerLine[i], centerLine[i + 1], centerLine[j], centerLine[j + 1])) {
        return true
      }
    }
  }
  return false
}

function segmentsCross(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): boolean {
  if (Math.max(a1.x, a2.x) < Math.min(b1.x, b2.x) || Math.max(b1.x, b2.x) < Math.min(a1.x, a2.x) ||
      Math.max(a1.y, a2.y) < Math.min(b1.y, b2.y) || Math.max(b1.y, b2.y) < Math.min(a1.y, a2.y)) return false
  const d1x = a2.x - a1.x
  const d1y = a2.y - a1.y
  const d2x = b2.x - b1.x
  const d2y = b2.y - b1.y
  const cross = d1x * d2y - d1y * d2x
  if (Math.abs(cross) < 1e-10) return Math.abs((b1.x - a1.x) * d1y - (b1.y - a1.y) * d1x) < 1e-10
  const t = ((b1.x - a1.x) * d2y - (b1.y - a1.y) * d2x) / cross
  const u = ((b1.x - a1.x) * d1y - (b1.y - a1.y) * d1x) / cross
  return t >= 0 && t <= 1 && u >= 0 && u <= 1
}

/** 预计成本（元）：按车道·米估算，仅用于 HUD 展示 */
export function estimateRoadCost(length: number, profile: CrossSectionProfile): number {
  const laneCount = Math.max(1, profile.lanes.length)
  return Math.round(length * laneCount * roadEditing.costPerLaneMeter)
}

// ============================================================
// 几何工具
// ============================================================

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 首尾方向夹角（度），用于 HUD 角度显示 */
export function headingDegrees(start: Point2D, end: Point2D): number {
  return Math.atan2(end.y - start.y, end.x - start.x) * (180 / Math.PI)
}

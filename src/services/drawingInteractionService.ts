import type {
  CrossSectionProfile,
  ElevationMode,
  Point2D,
  RoadNode,
  RoadSegment,
} from '@/types/road-network'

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
/** 过短路段阈值（米） */
export const MIN_SEGMENT_LENGTH = 2
/** 成本估算单价：元 /（米 · 车道） */
export const COST_PER_LANE_METER = 1200

/** 地面路段允许的高程偏移（米） */
export const GROUND_MAX_OFFSET = 1.5
/** 高架最小净空（米） */
export const BRIDGE_MIN_CLEARANCE = 4.5
/** 隧道最小覆土厚度（米） */
export const TUNNEL_MIN_COVER = 2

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
  nodeId?: string
  segmentId?: string
  /** 光标到吸附点的像素距离 */
  distancePx: number
}

export const SNAP_KIND_LABEL: Record<DrawSnapKind, string> = {
  NODE: '节点',
  SEGMENT: '分段（将分裂该分段并创建节点）',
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
  nodes: Map<string, RoadNode>
  segments: Map<string, RoadSegment>
  /** 该像素等于多少世界单位（1 / pxPerUnit） */
  pixelsToWorldUnits: (px: number) => number
  gridEnabled: boolean
  gridSize: number
  /** Alt 按下：禁用节点/分段/网格吸附，只保留自由落点 */
  disableSnap: boolean
  /** 上一次吸附目标，用于滞回 */
  previous: DrawSnapTarget | null
}

/** 将世界点投影到折线，返回最近点（无投影返回 null） */
export function projectOnPolyline(point: Point2D, polyline: Point2D[]): Point2D | null {
  if (polyline.length < 2) return null
  let best: Point2D | null = null
  let bestDist = Infinity
  for (let i = 0; i < polyline.length - 1; i++) {
    const proj = projectOnSegment(point, polyline[i], polyline[i + 1])
    const dist = distance(proj, point)
    if (dist < bestDist) {
      bestDist = dist
      best = proj
    }
  }
  return best
}

/**
 * 吸附优先级：现有节点 → 既有分段最近点 → 网格交点 → 自由地形。
 * 同类候选按距离最近优先；12px 进入 / 18px 释放形成滞回。
 */
export function resolveDrawSnap(input: ResolveDrawSnapInput): DrawSnapTarget {
  const free: DrawSnapTarget = { kind: 'FREE', point: input.raw, distancePx: 0 }
  if (input.disableSnap) return free

  const previous = input.previous
  if (previous && previous.kind !== 'FREE' && previous.kind !== 'GRID') {
    const kept = reusePrevious(previous, input)
    if (kept) return kept
  }

  const unitsPerPx = Math.max(input.pixelsToWorldUnits(1), 1e-6)
  const enterRadius = SNAP_ENTER_PX * unitsPerPx

  const node = nearestNode(input.raw, input.nodes, enterRadius, unitsPerPx)
  if (node) return node

  const segment = nearestSegment(input.raw, input.segments, enterRadius, unitsPerPx)
  if (segment) return segment

  if (input.gridEnabled && input.gridSize > 0) {
    const gridPoint = {
      x: Math.round(input.raw.x / input.gridSize) * input.gridSize,
      y: Math.round(input.raw.y / input.gridSize) * input.gridSize,
    }
    const distancePx = distance(gridPoint, input.raw) / unitsPerPx
    if (distancePx <= SNAP_ENTER_PX) {
      return { kind: 'GRID', point: gridPoint, distancePx }
    }
  }

  return free
}

function reusePrevious(previous: DrawSnapTarget, input: ResolveDrawSnapInput): DrawSnapTarget | null {
  const unitsPerPx = Math.max(input.pixelsToWorldUnits(1), 1e-6)
  const releaseRadius = SNAP_RELEASE_PX * unitsPerPx

  if (previous.kind === 'NODE') {
    const node = previous.nodeId ? input.nodes.get(previous.nodeId) : undefined
    if (!node) return null
    const distancePx = distance(node.position, input.raw) / unitsPerPx
    if (distancePx > SNAP_RELEASE_PX) return null
    return { kind: 'NODE', point: { ...node.position }, nodeId: node.id, distancePx }
  }

  if (previous.kind === 'SEGMENT') {
    const seg = previous.segmentId ? input.segments.get(previous.segmentId) : undefined
    if (!seg) return null
    const proj = projectOnPolyline(input.raw, seg.centerLine)
    if (!proj || distance(proj, input.raw) > releaseRadius) return null
    return {
      kind: 'SEGMENT',
      point: proj,
      segmentId: seg.id,
      distancePx: distance(proj, input.raw) / unitsPerPx,
    }
  }

  return null
}

function nearestNode(
  raw: Point2D,
  nodes: Map<string, RoadNode>,
  radius: number,
  unitsPerPx: number,
): DrawSnapTarget | null {
  let best: DrawSnapTarget | null = null
  let bestDist = radius
  for (const node of nodes.values()) {
    const dist = distance(node.position, raw)
    if (dist < bestDist) {
      bestDist = dist
      best = { kind: 'NODE', point: { ...node.position }, nodeId: node.id, distancePx: dist / unitsPerPx }
    }
  }
  return best
}

function nearestSegment(
  raw: Point2D,
  segments: Map<string, RoadSegment>,
  radius: number,
  unitsPerPx: number,
): DrawSnapTarget | null {
  let best: DrawSnapTarget | null = null
  let bestDist = radius
  for (const seg of segments.values()) {
    const proj = projectOnPolyline(raw, seg.centerLine)
    if (!proj) continue
    const dist = distance(proj, raw)
    if (dist < bestDist) {
      bestDist = dist
      best = { kind: 'SEGMENT', point: proj, segmentId: seg.id, distancePx: dist / unitsPerPx }
    }
  }
  return best
}

// ============================================================
// 高程步进与坡度
// ============================================================

/**
 * 调整终点高程并夹紧到该模式的允许范围：
 * GROUND 仅允许 ±1.5m 微调；BRIDGE 不低于最小净空；TUNNEL 不浅于覆土厚度。
 */
export function adjustElevation(current: number, mode: ElevationMode, delta: number): number {
  const next = current + delta
  switch (mode) {
    case 'GROUND':
      return clamp(next, -GROUND_MAX_OFFSET, GROUND_MAX_OFFSET)
    case 'BRIDGE':
      return Math.max(BRIDGE_MIN_CLEARANCE, next)
    case 'TUNNEL':
      return Math.min(-TUNNEL_MIN_COVER, next)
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
  /** 需要做自相交检测的既有路段 */
  existingSegments: Iterable<RoadSegment>
  /** 起点所属节点，与其相连的路段允许端点相接 */
  startNodeId?: string | null
  /** 允许闭合回路（终点落回起点附近） */
  closesLoop?: boolean
}

export interface SegmentValidation {
  valid: boolean
  reason: string | null
}

/** 校验顺序：过短 → 坡度 → 自相交，返回首个失败原因 */
export function validateSegment(input: SegmentValidationInput): SegmentValidation {
  if (input.length < MIN_SEGMENT_LENGTH) {
    return { valid: false, reason: `过短（需 ≥ ${MIN_SEGMENT_LENGTH}m）` }
  }
  if (!input.allowSteep && input.slopePct > input.slopeLimit + 1e-6) {
    return { valid: false, reason: `坡度超限（${input.slopePct.toFixed(1)}% > ${input.slopeLimit}%）` }
  }
  if (crossesExistingRoad(input)) {
    return { valid: false, reason: '自相交：不能与既有道路在地面交叉' }
  }
  return { valid: true, reason: null }
}

/**
 * 中心线与既有路段（除起点/终点相接者）发生交叉即视为自相交。
 * 端点相接（共享节点）不算交叉。
 */
function crossesExistingRoad(input: SegmentValidationInput): boolean {
  const cl = input.centerLine
  if (cl.length < 2) return false
  const startNode = input.startNodeId ? input.startNodeId : null
  for (const seg of input.existingSegments) {
    if (startNode && (seg.startNodeId === startNode || seg.endNodeId === startNode)) continue
    for (let i = 0; i < cl.length - 1; i++) {
      for (let j = 0; j < seg.centerLine.length - 1; j++) {
        if (segmentsCross(cl[i], cl[i + 1], seg.centerLine[j], seg.centerLine[j + 1])) {
          return true
        }
      }
    }
  }
  return false
}

function segmentsCross(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D): boolean {
  const d1x = a2.x - a1.x
  const d1y = a2.y - a1.y
  const d2x = b2.x - b1.x
  const d2y = b2.y - b1.y
  const cross = d1x * d2y - d1y * d2x
  if (Math.abs(cross) < 1e-10) return false
  const t = ((b1.x - a1.x) * d2y - (b1.y - a1.y) * d2x) / cross
  const u = ((b1.x - a1.x) * d1y - (b1.y - a1.y) * d1x) / cross
  // 端点相接（t/u 接近 0 或 1）不算交叉，留 2% 容差
  const EPS = 0.02
  return t > EPS && t < 1 - EPS && u > EPS && u < 1 - EPS
}

/** 预计成本（元）：按车道·米估算，仅用于 HUD 展示 */
export function estimateRoadCost(length: number, profile: CrossSectionProfile): number {
  const laneCount = Math.max(1, profile.lanes.length)
  return Math.round(length * laneCount * COST_PER_LANE_METER)
}

// ============================================================
// 几何工具
// ============================================================

export function distance(a: Point2D, b: Point2D): number {
  const dx = a.x - b.x
  const dy = a.y - b.y
  return Math.sqrt(dx * dx + dy * dy)
}

export function projectOnSegment(p: Point2D, a: Point2D, b: Point2D): Point2D {
  const abx = b.x - a.x
  const aby = b.y - a.y
  const len2 = abx * abx + aby * aby
  if (len2 < 1e-12) return { x: a.x, y: a.y }
  let t = ((p.x - a.x) * abx + (p.y - a.y) * aby) / len2
  t = clamp(t, 0, 1)
  return { x: a.x + abx * t, y: a.y + aby * t }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** 折线长度 */
export function polylineLength(points: Point2D[]): number {
  let total = 0
  for (let i = 0; i < points.length - 1; i++) total += distance(points[i], points[i + 1])
  return total
}

/** 首尾方向夹角（度），用于 HUD 角度显示 */
export function headingDegrees(start: Point2D, end: Point2D): number {
  return Math.atan2(end.y - start.y, end.x - start.x) * (180 / Math.PI)
}
import type { Point2D } from '@/types/road-network'

// ============================================================
// 折线几何原语（纯函数，无 Vue / Three.js 依赖）
// 供画路吸附（drawingInteractionService）与拓扑愈合（topologyHealingService）共用：
// 投影、弧长、按弧长取点/截取
// ============================================================

/** 两点间欧氏距离 */
export function distance(a: Point2D, b: Point2D): number {
  const dx = a.x - b.x
  const dy = a.y - b.y
  return Math.sqrt(dx * dx + dy * dy)
}

/** 折线总长度 */
export function polylineLength(points: Point2D[]): number {
  let total = 0
  for (let i = 0; i < points.length - 1; i++) total += distance(points[i], points[i + 1])
  return total
}

/** 点在网段 ab 上的投影参数 t ∈ [0,1]（退化线段返回 0） */
export function projectTOnSegment(p: Point2D, a: Point2D, b: Point2D): number {
  const abx = b.x - a.x
  const aby = b.y - a.y
  const apx = p.x - a.x
  const apy = p.y - a.y
  const abLen2 = abx * abx + aby * aby
  if (abLen2 < 1e-10) return 0
  return Math.max(0, Math.min(1, (apx * abx + apy * aby) / abLen2))
}

/** 点在线段 ab 上的最近点（端点夹紧） */
export function projectOnSegment(p: Point2D, a: Point2D, b: Point2D): Point2D {
  const t = projectTOnSegment(p, a, b)
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}

/** 点投影到折线的最近点（无投影返回 null） */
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

/** 点投影到折线的弧长位置（从起点算起，米） */
export function projectArcOnPolyline(point: Point2D, polyline: Point2D[]): number | null {
  if (polyline.length < 2) return null
  let bestArc = 0
  let bestDistance = Infinity
  let accumulated = 0
  for (let i = 0; i < polyline.length - 1; i++) {
    const segLength = distance(polyline[i], polyline[i + 1])
    const t = projectTOnSegment(point, polyline[i], polyline[i + 1])
    const projection = {
      x: polyline[i].x + t * (polyline[i + 1].x - polyline[i].x),
      y: polyline[i].y + t * (polyline[i + 1].y - polyline[i].y),
    }
    const dist = distance(projection, point)
    if (dist < bestDistance) {
      bestDistance = dist
      bestArc = accumulated + segLength * t
    }
    accumulated += segLength
  }
  return bestArc
}

/** 折线上指定弧长处的点（超出范围夹紧到端点） */
export function pointAtArc(centerLine: Point2D[], targetArc: number): Point2D {
  let accumulated = 0
  for (let i = 0; i < centerLine.length - 1; i++) {
    const segLength = distance(centerLine[i], centerLine[i + 1])
    if (targetArc <= accumulated + segLength || i === centerLine.length - 2) {
      const t = segLength < 1e-10 ? 0 : Math.min(1, Math.max(0, (targetArc - accumulated) / segLength))
      return {
        x: centerLine[i].x + (centerLine[i + 1].x - centerLine[i].x) * t,
        y: centerLine[i].y + (centerLine[i + 1].y - centerLine[i].y) * t,
      }
    }
    accumulated += segLength
  }
  return { ...centerLine[centerLine.length - 1] }
}

/** 截取 [fromArc, toArc] 之间的折线（端点插值，不强制节点坐标） */
export function subPolyline(centerLine: Point2D[], fromArc: number, toArc: number): Point2D[] {
  const points: Point2D[] = [pointAtArc(centerLine, fromArc)]
  let accumulated = 0
  for (let i = 0; i < centerLine.length - 1; i++) {
    accumulated += distance(centerLine[i], centerLine[i + 1])
    if (accumulated > fromArc + 1e-6 && accumulated < toArc - 1e-6) {
      points.push({ ...centerLine[i + 1] })
    }
  }
  const end = pointAtArc(centerLine, toArc)
  if (distance(points[points.length - 1], end) > 1e-6) points.push(end)
  return points
}
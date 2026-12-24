import type { ElevationProfile, Point2D } from '@/types/road-network'
import { distance, polylineLength, projectArcOnPolyline } from './polylineGeometry'

/** 与平面交点采用相同的米制浮点容差，不按道路类型推断连接关系。 */
export const ELEVATION_EPS = 1e-6

export function sameElevation(a: number, b: number): boolean {
  return Math.abs(a - b) <= ELEVATION_EPS
}

export type RoadPath = { centerLine: Point2D[]; elevation: Pick<ElevationProfile, 'startZ' | 'endZ'> }

export function elevationAtArc({ startZ, endZ }: RoadPath['elevation'], arc: number, length: number): number {
  if (length < 1e-6) return startZ
  return startZ + (endZ - startZ) * Math.min(1, Math.max(0, arc / length))
}

export function elevationAtPoint({ centerLine, elevation }: RoadPath, point: Point2D): number {
  if (elevation.startZ === elevation.endZ) return elevation.startZ
  return elevationAtArc(elevation, projectArcOnPolyline(point, centerLine) ?? 0, polylineLength(centerLine))
}

/** 同一断面的所有横向偏移共用中心线里程和高程，弯道内外侧不各自计长。 */
export interface RoadSection extends Point2D {
  arc: number
  z: number
  nx: number
  ny: number
}

export function roadSections(points: Point2D[], elevation: RoadPath['elevation']): RoadSection[] {
  const length = polylineLength(points)
  let arc = 0
  return points.map((p, i) => {
    const prev = points[Math.max(0, i - 1)]
    const next = points[Math.min(points.length - 1, i + 1)]
    arc += distance(prev, p)
    const span = distance(prev, next) || 1
    return {
      x: p.x, y: p.y, arc, z: elevationAtArc(elevation, arc, length),
      nx: (prev.y - next.y) / span, ny: (next.x - prev.x) / span,
    }
  })
}

/** 查找包含指定里程的区间。端点仍保留相邻切向，供车辆定向。 */
export function sectionInterval(sections: RoadSection[], arc: number): number {
  let lo = 0, hi = sections.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1
    if (sections[mid].arc <= arc) lo = mid
    else hi = mid
  }
  return lo
}

// 对断面的两条边做相同比例的插值。路口切口、路面和标线共享同一组坐标。
export function cutAt(sections: RoadSection[], arc: number): RoadSection {
  const i = sectionInterval(sections, arc)
  const a = sections[i], b = sections[i + 1]
  const t = (arc - a.arc) / (b.arc - a.arc || 1)
  return {
    arc, x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t,
    nx: a.nx + (b.nx - a.nx) * t, ny: a.ny + (b.ny - a.ny) * t,
    z: a.z + (b.z - a.z) * t,
  }
}

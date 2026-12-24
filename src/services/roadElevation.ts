import type { ElevationProfile, Point2D } from '@/types/road-network'
import { polylineLength, projectArcOnPolyline } from './polylineGeometry'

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

import type { RoadSection } from '@/services/roadElevation'
import { Delaunay } from 'd3-delaunay'
import type { Point2D, MeshData } from '@/types/road-network'

function emptyMesh(): MeshData {
  return {
    positions: new Float32Array(0),
    indices: new Uint32Array(0),
    uvs: new Float32Array(0),
    normals: new Float32Array(0),
  }
}

/** 射线法（奇偶规则）判断点是否在多边形内部；凹多边形同样适用 */
export function pointInPolygon(point: Point2D, polygon: Point2D[]): boolean {
  if (polygon.length < 3) return false
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]
    const b = polygon[j]
    const straddles = (a.y > point.y) !== (b.y > point.y)
    if (!straddles) continue
    const crossX = ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x
    if (point.x < crossX) inside = !inside
  }
  return inside
}

/**
 * Delaunay 三角剖分 + 质心过滤。
 * Delaunay 凸包会填平凹角，因此丢弃质心落在多边形外的三角形，
 * 保证凹形路口铺面不会溢出到道路之外。
 */
export function triangulatePolygon(polygon: Point2D[], elevation = 0): MeshData {
  if (polygon.length < 3) return emptyMesh()

  const flat = new Float64Array(polygon.length * 2)
  for (let i = 0; i < polygon.length; i++) {
    flat[i * 2] = polygon[i].x
    flat[i * 2 + 1] = polygon[i].y
  }

  const delaunay = new Delaunay(flat)
  const triangles = delaunay.triangles

  const positions = new Float32Array(polygon.length * 3)
  const normals = new Float32Array(polygon.length * 3)
  const uvs = new Float32Array(polygon.length * 2)

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
  for (const p of polygon) {
    if (p.x < minX) minX = p.x
    if (p.x > maxX) maxX = p.x
    if (p.y < minY) minY = p.y
    if (p.y > maxY) maxY = p.y
  }
  const sizeX = maxX - minX || 1
  const sizeY = maxY - minY || 1

  for (let i = 0; i < polygon.length; i++) {
    positions[i * 3] = polygon[i].x
    positions[i * 3 + 1] = elevation
    positions[i * 3 + 2] = polygon[i].y
    normals[i * 3] = 0
    normals[i * 3 + 1] = 1
    normals[i * 3 + 2] = 0
    uvs[i * 2] = (polygon[i].x - minX) / sizeX
    uvs[i * 2 + 1] = (polygon[i].y - minY) / sizeY
  }

  // 只保留质心在多边形内的三角形；同时翻转绕序以适配 Three.js（y 轴向上）
  const kept: number[] = []
  for (let i = 0; i < triangles.length; i += 3) {
    const a = polygon[triangles[i]]
    const b = polygon[triangles[i + 1]]
    const c = polygon[triangles[i + 2]]
    const centroid = { x: (a.x + b.x + c.x) / 3, y: (a.y + b.y + c.y) / 3 }
    if (!pointInPolygon(centroid, polygon)) continue
    kept.push(triangles[i], triangles[i + 2], triangles[i + 1])
  }
  if (kept.length === 0) return emptyMesh()

  return { positions, indices: new Uint32Array(kept), uvs, normals }
}

/** 路面与贴花共用断面的横向法线、纵向里程和朝上的绕序。 */
export function triangulateRibbon(sections: RoadSection[], halfWidth: number, offset = 0, lift = 0): MeshData {
  const count = sections.length
  if (count < 2) {
    return {
      positions: new Float32Array(0),
      indices: new Uint32Array(0),
      uvs: new Float32Array(0),
      normals: new Float32Array(0),
    }
  }

  const vertexCount = count * 2
  const positions = new Float32Array(vertexCount * 3)
  const normals = new Float32Array(vertexCount * 3)
  const uvs = new Float32Array(vertexCount * 2)
  const indices = new Uint32Array((count - 1) * 6)

  const length = sections[count - 1].arc || 1
  for (let i = 0; i < count; i++) {
    const { x, y, nx, ny, z, arc } = sections[i]
    const prev = sections[Math.max(0, i - 1)]
    const next = sections[Math.min(count - 1, i + 1)]
    const grade = (next.z - prev.z) / (next.arc - prev.arc || 1)
    const up = 1 / Math.hypot(1, grade)
    for (let side = 0; side < 2; side++) {
      const j = i * 2 + side
      const d = offset + (side === 0 ? halfWidth : -halfWidth)
      positions[j * 3] = x + nx * d
      positions[j * 3 + 1] = z + lift
      positions[j * 3 + 2] = y + ny * d
      normals[j * 3] = -ny * grade * up
      normals[j * 3 + 1] = up
      normals[j * 3 + 2] = nx * grade * up
      uvs[j * 2] = side
      uvs[j * 2 + 1] = arc / length
    }
  }

  for (let i = 0; i < count - 1; i++) {
    const a = i * 2
    const b = i * 2 + 1
    const c = (i + 1) * 2
    const d = (i + 1) * 2 + 1
    const idx = i * 6
    indices[idx] = a
    indices[idx + 1] = c
    indices[idx + 2] = b
    indices[idx + 3] = b
    indices[idx + 4] = c
    indices[idx + 5] = d
  }

  return { positions, indices, uvs, normals }
}

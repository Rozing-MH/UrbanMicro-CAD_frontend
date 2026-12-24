import { describe, expect, it } from 'vitest'
import { pointInPolygon, triangulatePolygon } from '@/adapters/DelaunayTriangulator'
import type { Point2D } from '@/types/road-network'

// 凹多边形（L 形）路口铺面：Delaunay 凸包会填平凹角，必须按质心过滤掉溢出三角形

/** L 形多边形：面积 = 10×4 + 4×6 = 64 */
const L_SHAPE: Point2D[] = [
  { x: 0, y: 0 },
  { x: 10, y: 0 },
  { x: 10, y: 4 },
  { x: 4, y: 4 },
  { x: 4, y: 10 },
  { x: 0, y: 10 },
]

function triangleArea(a: Point2D, b: Point2D, c: Point2D): number {
  return Math.abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)) / 2
}

function triangleContains(a: Point2D, b: Point2D, c: Point2D, p: Point2D): boolean {
  const sign = (u: Point2D, v: Point2D, w: Point2D) =>
    (u.x - w.x) * (v.y - w.y) - (v.x - w.x) * (u.y - w.y)
  const d1 = sign(p, a, b)
  const d2 = sign(p, b, c)
  const d3 = sign(p, c, a)
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0
  return !(hasNeg && hasPos)
}

describe('pointInPolygon', () => {
  it('accepts points inside both the solid arm and the vertical arm', () => {
    expect(pointInPolygon({ x: 2, y: 2 }, L_SHAPE)).toBe(true)
    expect(pointInPolygon({ x: 2, y: 8 }, L_SHAPE)).toBe(true)
    expect(pointInPolygon({ x: 8, y: 2 }, L_SHAPE)).toBe(true)
  })

  it('rejects points in the concave notch and outside the hull', () => {
    // 凹角区域：位于凸包内但不在多边形内
    expect(pointInPolygon({ x: 8, y: 8 }, L_SHAPE)).toBe(false)
    expect(pointInPolygon({ x: 11, y: 2 }, L_SHAPE)).toBe(false)
    expect(pointInPolygon({ x: 2, y: 11 }, L_SHAPE)).toBe(false)
  })

  it('rejects degenerate polygons without three vertices', () => {
    expect(pointInPolygon({ x: 0, y: 0 }, [])).toBe(false)
    expect(pointInPolygon({ x: 0, y: 0 }, [{ x: 0, y: 0 }, { x: 1, y: 1 }])).toBe(false)
  })
})

describe('triangulatePolygon', () => {
  it('covers exactly the L-shape area without filling the notch', () => {
    const mesh = triangulatePolygon(L_SHAPE)
    expect(mesh.indices.length).toBeGreaterThan(0)
    expect(mesh.indices.length % 3).toBe(0)

    let covered = 0
    for (let i = 0; i < mesh.indices.length; i += 3) {
      const a = L_SHAPE[mesh.indices[i]]
      const b = L_SHAPE[mesh.indices[i + 1]]
      const c = L_SHAPE[mesh.indices[i + 2]]
      const area = triangleArea(a, b, c)
      expect(area).toBeGreaterThan(1e-9)
      covered += area
      // 凹角落点不得被任何保留的三角形覆盖
      expect(triangleContains(a, b, c, { x: 8, y: 8 })).toBe(false)
    }
    // 保留三角形面积之和应等于多边形面积（凸包填平凹角会明显超出）
    expect(covered).toBeCloseTo(64, 6)
  })

  it('bakes the given elevation into every vertex', () => {
    const mesh = triangulatePolygon(L_SHAPE, 1.5)
    for (let i = 0; i < mesh.positions.length; i += 3) {
      expect(mesh.positions[i + 1]).toBeCloseTo(1.5, 6)
    }
  })

  it('returns an empty mesh for degenerate polygons', () => {
    const mesh = triangulatePolygon([{ x: 0, y: 0 }, { x: 1, y: 1 }])
    expect(mesh.positions.length).toBe(0)
    expect(mesh.indices.length).toBe(0)
  })

  it('returns a fresh empty mesh on each call (no shared buffers)', () => {
    const first = triangulatePolygon([])
    const second = triangulatePolygon([])
    expect(first.positions).not.toBe(second.positions)
    expect(first.indices).not.toBe(second.indices)
  })
})
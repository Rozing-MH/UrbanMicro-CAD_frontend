import { describe, it, expect } from 'vitest'
import {
  offsetPolygon,
  unionPolygons,
  differencePolygons,
  buildRoadPolygon,
} from '@/adapters/Clipper2DAdapter'
import type { Point2D } from '@/types/road-network'

// ============================================================
// 辅助函数
// ============================================================

function square(x: number, y: number, size: number): Point2D[] {
  return [
    { x, y },
    { x: x + size, y },
    { x: x + size, y: y + size },
    { x, y: y + size },
  ]
}

/** 多边形面积（与绕序无关） */
function area(polygon: Point2D[]): number {
  return Math.abs(signedArea(polygon))
}

/** 带符号面积：逆时针为正、顺时针（洞）为负 */
function signedArea(polygon: Point2D[]): number {
  let sum = 0
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i]
    const b = polygon[(i + 1) % polygon.length]
    sum += a.x * b.y - b.x * a.y
  }
  return sum / 2
}

/** 所有多边形的面积之和 */
function totalArea(polygons: Point2D[][]): number {
  return polygons.reduce((acc, polygon) => acc + area(polygon), 0)
}

/** 带符号面积之和：洞多边形为负值 */
function totalSignedArea(polygons: Point2D[][]): number {
  return polygons.reduce((acc, polygon) => acc + signedArea(polygon), 0)
}

function bounds(polygons: Point2D[][]): { minX: number; maxX: number; minY: number; maxY: number } {
  const xs = polygons.flat().map((p) => p.x)
  const ys = polygons.flat().map((p) => p.y)
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) }
}

// ============================================================
// offsetPolygon
// ============================================================

describe('offsetPolygon', () => {
  it('外扩正方形使面积增大', () => {
    const result = offsetPolygon(square(0, 0, 10), 1)
    expect(result).toHaveLength(1)
    expect(area(result[0])).toBeCloseTo(144, 3) // 12 x 12
  })

  it('内缩正方形使面积减小', () => {
    const result = offsetPolygon(square(0, 0, 10), -1)
    expect(result).toHaveLength(1)
    expect(area(result[0])).toBeCloseTo(64, 3) // 8 x 8
  })

  it('点数不足 3 时返回空数组', () => {
    expect(offsetPolygon([{ x: 0, y: 0 }, { x: 1, y: 1 }], 1)).toEqual([])
  })
})

// ============================================================
// unionPolygons
// ============================================================

describe('unionPolygons', () => {
  it('subjects 为空时返回 clips 的副本', () => {
    const clips = [square(0, 0, 10)]
    const result = unionPolygons([], clips)
    expect(result).toHaveLength(1)
    expect(area(result[0])).toBeCloseTo(100, 3)
    // 必须是新对象，不能与原数组共享引用
    expect(result[0][0]).not.toBe(clips[0][0])
    expect(result[0][0]).toEqual(clips[0][0])
  })

  it('合并两个相邻正方形得到更大面积', () => {
    const result = unionPolygons([square(0, 0, 10)], [square(10, 0, 10)])
    expect(totalArea(result)).toBeCloseTo(200, 3)
    const b = bounds(result)
    expect(b.minX).toBeCloseTo(0, 3)
    expect(b.maxX).toBeCloseTo(20, 3)
  })

  it('完全重叠的正方形并集面积不变', () => {
    const result = unionPolygons([square(0, 0, 10)], [square(0, 0, 10)])
    expect(totalArea(result)).toBeCloseTo(100, 3)
  })

  it('clips 为空时保留 subjects', () => {
    const result = unionPolygons([square(0, 0, 10)], [])
    expect(totalArea(result)).toBeCloseTo(100, 3)
  })
})

// ============================================================
// differencePolygons
// ============================================================

describe('differencePolygons', () => {
  it('大正方形挖去中心小正方形，面积减少', () => {
    const result = differencePolygons([square(0, 0, 10)], [square(4, 4, 2)])
    // Clipper 输出外环（逆时针）+ 洞（顺时针），带符号面积求和即真实面积
    expect(totalSignedArea(result)).toBeCloseTo(100 - 4, 3)
    expect(totalArea(result)).toBeCloseTo(100 + 4, 3)
  })

  it('完全被挖去时返回空数组', () => {
    const result = differencePolygons([square(0, 0, 10)], [square(-1, -1, 12)])
    expect(result).toEqual([])
  })

  it('subjects 为空时返回空数组', () => {
    expect(differencePolygons([], [square(0, 0, 10)])).toEqual([])
  })
})

// ============================================================
// buildRoadPolygon — 道路带（ribbon）
// ============================================================

describe('buildRoadPolygon', () => {
  it('直线中心线生成矩形道路带', () => {
    const polygon = buildRoadPolygon([{ x: 0, y: 0 }, { x: 10, y: 0 }], 2)
    expect(polygon).toHaveLength(4)
    expect(area(polygon)).toBeCloseTo(40, 3) // 10 x 4

    const b = bounds([polygon])
    expect(b.minX).toBeCloseTo(0, 3)
    expect(b.maxX).toBeCloseTo(10, 3)
    expect(b.minY).toBeCloseTo(-2, 3)
    expect(b.maxY).toBeCloseTo(2, 3)
  })

  it('不能在整条中心线四周外扩成胖环（面积应接近长条而非圆环）', () => {
    const polygon = buildRoadPolygon([{ x: 0, y: 0 }, { x: 10, y: 0 }], 1)
    // 若误用 ClipperOffset 闭合折线，面积会远大于 10 x 2
    expect(area(polygon)).toBeCloseTo(20, 3)
  })

  it('折线中心线沿每段法向生成边界', () => {
    const polygon = buildRoadPolygon(
      [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }],
      1,
    )
    // 2 个点 * 左右两侧 * 3 个中心线点 = 6 个顶点
    expect(polygon).toHaveLength(6)
    // 直角拐点处法向取前后点连线的平均值，面积略大于两段矩形之和（20）
    expect(area(polygon)).toBeCloseTo(34.14, 1)
  })

  it('中心线不足两点时返回空数组', () => {
    expect(buildRoadPolygon([{ x: 0, y: 0 }], 2)).toEqual([])
  })

  it('halfWidth <= 0 时返回空数组', () => {
    expect(buildRoadPolygon([{ x: 0, y: 0 }, { x: 10, y: 0 }], 0)).toEqual([])
  })

  it('重复点被跳过，不影响边界数量', () => {
    const polygon = buildRoadPolygon(
      [{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 10, y: 0 }],
      2,
    )
    expect(polygon).toHaveLength(4)
  })
})
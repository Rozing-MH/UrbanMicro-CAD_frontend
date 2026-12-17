import ClipperLib from 'clipper-lib'
import type { Point2D } from '@/types/road-network'

/**
 * clipper-lib 6.x 适配层。
 *
 * 与 5.x 的两处关键差异（本文件存在的原因）：
 * 1. 点对象是 `{ X, Y }` 整数，不是 `[x, y]` 数组；
 * 2. `ClipperLib.JS.ScaleUpPaths` 原地修改且没有返回值，
 *    因此不能写成 `const scaled = ScaleUpPaths(...)`。
 *
 * 坐标缩放：Clipper 只接受整数，统一放大 SCALE 倍后取整，输出时还原。
 */

const SCALE = 1000

interface ClipperPoint {
  X: number
  Y: number
}
type ClipperPath = ClipperPoint[]

function toClipperPath(points: Point2D[]): ClipperPath {
  return points.map((p) => ({ X: Math.round(p.x * SCALE), Y: Math.round(p.y * SCALE) }))
}

function fromClipperPath(path: ClipperPath): Point2D[] {
  return path.map((p) => ({ x: p.X / SCALE, y: p.Y / SCALE }))
}

function toClipperPaths(polygons: Point2D[][]): ClipperPath[] {
  return polygons.map(toClipperPath)
}

/** 对闭合多边形做等距外扩/内缩，返回可能的多段结果（Clipper 可能拆分） */
export function offsetPolygon(polygon: Point2D[], delta: number): Point2D[][] {
  if (polygon.length < 3) return []
  const solution: ClipperPath[] = []
  const co = new ClipperLib.ClipperOffset()
  co.AddPath(toClipperPath(polygon), ClipperLib.JoinType.jtMiter, ClipperLib.EndType.etClosedPolygon)
  co.Execute(solution, delta * SCALE)
  return solution.map(fromClipperPath)
}

/** 多边形并集：subjects ∪ clips */
export function unionPolygons(subjects: Point2D[][], clips: Point2D[][]): Point2D[][] {
  if (subjects.length === 0) return clips.map((polygon) => polygon.map((p) => ({ ...p })))
  const solution: ClipperPath[] = []
  const clipper = new ClipperLib.Clipper()
  clipper.AddPaths(toClipperPaths(subjects), ClipperLib.PolyType.ptSubject, true)
  if (clips.length > 0) {
    clipper.AddPaths(toClipperPaths(clips), ClipperLib.PolyType.ptClip, true)
  }
  clipper.Execute(
    ClipperLib.ClipType.ctUnion,
    solution,
    ClipperLib.PolyFillType.pftNonZero,
    ClipperLib.PolyFillType.pftNonZero,
  )
  return solution.map(fromClipperPath)
}

/** 多边形差集：subjects − clips */
export function differencePolygons(subjects: Point2D[][], clips: Point2D[][]): Point2D[][] {
  if (subjects.length === 0) return []
  const solution: ClipperPath[] = []
  const clipper = new ClipperLib.Clipper()
  clipper.AddPaths(toClipperPaths(subjects), ClipperLib.PolyType.ptSubject, true)
  if (clips.length > 0) {
    clipper.AddPaths(toClipperPaths(clips), ClipperLib.PolyType.ptClip, true)
  }
  clipper.Execute(
    ClipperLib.ClipType.ctDifference,
    solution,
    ClipperLib.PolyFillType.pftNonZero,
    ClipperLib.PolyFillType.pftNonZero,
  )
  return solution.map(fromClipperPath)
}

/**
 * 由中心线生成道路带（ribbon）多边形：
 * 沿中心线逐点求法向，左侧边界正序 + 右侧边界逆序闭合。
 *
 * 注意：不能把中心线当作闭合多边形交给 ClipperOffset —— 那样会把折线
 * 四周全部外扩成一个"胖环"，而不是道路带。
 */
export function buildRoadPolygon(centerLine: Point2D[], halfWidth: number): Point2D[] {
  if (centerLine.length < 2 || halfWidth <= 0) return []

  const left: Point2D[] = []
  const right: Point2D[] = []

  for (let i = 0; i < centerLine.length; i++) {
    const point = centerLine[i]
    let dx: number
    let dy: number
    if (i === 0) {
      dx = centerLine[1].x - point.x
      dy = centerLine[1].y - point.y
    } else if (i === centerLine.length - 1) {
      dx = point.x - centerLine[i - 1].x
      dy = point.y - centerLine[i - 1].y
    } else {
      dx = centerLine[i + 1].x - centerLine[i - 1].x
      dy = centerLine[i + 1].y - centerLine[i - 1].y
    }
    const len = Math.hypot(dx, dy)
    if (len < 1e-9) continue
    const nx = -dy / len
    const ny = dx / len
    left.push({ x: point.x + nx * halfWidth, y: point.y + ny * halfWidth })
    right.push({ x: point.x - nx * halfWidth, y: point.y - ny * halfWidth })
  }

  if (left.length < 2) return []
  return [...left, ...right.reverse()]
}
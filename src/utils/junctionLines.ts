import * as THREE from 'three'
import type { JunctionLine, Point2D } from '@/types/road-network'
import { distance, projectOnPolyline } from '@/services/polylineGeometry'
import { junctionHeight } from './junctionMarkings'
import { MARKING_WIDTH } from './roadMarkings'

// 保存节点局部坐标，移动路口时标线同行。按弧长采样使弯道内的虚线节距稳定。
function samples(line: JunctionLine) {
  const vector = (p: Point2D) => new THREE.Vector2(p.x,p.y)
  const a = vector(line.start), b = vector(line.end)
  const curve = line.control ? new THREE.QuadraticBezierCurve(a,vector(line.control),b) : new THREE.LineCurve(a,b)
  const length = curve.getLength()
  if (!Number.isFinite(length) || length < .1) return []
  return curve.getSpacedPoints(Math.min(512,Math.ceil(length/.2)))
}

export function nearestJunctionLine(lines: JunctionLine[], point: Point2D) {
  let best = 1.2, index = -1
  lines.forEach((line,i) => {
    const p = projectOnPolyline(point,samples(line))
    if (!p) return
    const d = distance(p,point)
    if (d < best) { best = d; index = i }
  })
  return index
}

export function junctionLineGeometry(origin: Point2D, lines: JunctionLine[], surface: THREE.BufferGeometry,
  preview = false) {
  const height = junctionHeight(surface)
  const out: number[] = []
  const half = preview ? .16 : MARKING_WIDTH/2
  const lift = preview ? .085 : .04
  for (const line of lines) {
    const path = samples(line)
    let arc = 0
    let last: number[] | undefined
    for (let i=0; i<path.length; i++) {
      const p = path[i], a = path[Math.max(0,i-1)], b = path[Math.min(path.length-1,i+1)]
      const span = distance(a,b)
      const step = distance(a,p)
      arc += step
      if (span < 1e-6) { last = undefined; continue }
      const x = origin.x+p.x, y = origin.y+p.y
      const dx = (a.y-b.y)*half/span, dy = (b.x-a.x)*half/span
      const left = height(x+dx,y+dy), right = height(x-dx,y-dy)
      // 切口或手调边界变化后不跨越空白区域连线。
      if (left === undefined || right === undefined) { last = undefined; continue }
      const row = [x+dx,left+lift,y+dy, x-dx,right+lift,y-dy]
      if (last && (line.type==='SOLID_WHITE' || (arc-step/2)%2.4 < 1.2)) {
        out.push(...last,...row.slice(0,3), ...row,...last.slice(3))
      }
      last = row
    }
  }
  if (!out.length) return
  return new THREE.BufferGeometry().setAttribute('position',new THREE.Float32BufferAttribute(out,3))
}

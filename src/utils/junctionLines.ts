import * as THREE from 'three'
import type { JunctionLine, Point2D, RoadSegment } from '@/types/road-network'
import { distance, polylineLength, projectOnPolyline } from '@/services/polylineGeometry'
import { lanePort } from '@/services/connectorGuide'
import { dividerRuns, type DividerRule, type SignalEnds } from '@/services/dividerRanges'
import type { JunctionLayout } from '@/services/junctionGeometry'
import type { RoadSection } from '@/services/roadElevation'
import { interval, junctionHeight } from './junctionMarkings'
import { buildMarkingSpecs, MARKING_WIDTH } from './roadMarkings'

export interface TurnAnchor {
  armId: string
  point: Point2D
  inward: Point2D
}

/** 鼠标可沿临近切口的实际弯道取点，落笔位置始终固定在路口边界。 */
export function turnTargets(origin: Point2D, arm: JunctionLayout['arms'][number], seg: RoadSegment,
  sections: RoadSection[], signals: SignalEnds, cut: number, overrides?: ReadonlyMap<number,DividerRule>) {
  const length = sections.at(-1)!.arc
  const reach = Math.min(12,length)
  const approach = arm.start ? interval(sections,0,reach) : interval(sections,length-reach,length)
  const local = (p: Point2D) => ({x:p.x-origin.x,y:p.y-origin.y})
  return buildMarkingSpecs(seg.profile).flatMap(({kind,laneIndex,offset})=>{
    if (kind!=='WHITE_DASHED' || laneIndex===undefined) return []
    const runs = dividerRuns(length,seg.profile.lanes[laneIndex].direction,signals,overrides?.get(laneIndex),cut,seg.length)
    const tip = arm.start ? runs[0] : runs.at(-1)
    if (!tip || tip.type==='NONE') return []
    const port = lanePort(arm.section,offset,arm.start)
    const norm = Math.hypot(port.outward.x,port.outward.y)
    if (norm<1e-6) return []
    const inward = {x:-port.outward.x/norm,y:-port.outward.y/norm}
    const anchor: TurnAnchor = {armId:arm.id,point:local(port.point),inward}
    const path = approach.map(s=>local(lanePort(s,offset,arm.start).point))
    return [{anchor,path}]
  })
}

export function nearestTurnAnchor(point: Point2D, targets: ReturnType<typeof turnTargets>, segmentId?: string) {
  let best = Infinity, snap: TurnAnchor | undefined
  for (const {anchor,path} of targets) {
    if (segmentId && anchor.armId!==segmentId) continue
    const a = anchor.point
    const inside = {x:a.x+2*anchor.inward.x,y:a.y+2*anchor.inward.y}
    const foot = projectOnPolyline(point,segmentId ? path : [a,inside])
    if (!foot || distance(foot,point)>1.5) continue
    const score = distance(foot,point)+.01*distance(a,point)
    if (score<best) { best=score; snap=anchor }
  }
  return snap
}

/** 两切线相交时按圆弧的三次贝塞尔近似分别缩放两侧。近平行或交点在背后时按弦长过渡。 */
export function autoTurn(from: TurnAnchor, to: TurnAnchor, type: JunctionLine['type']): JunctionLine | undefined {
  const {point:start,inward:u} = from, {point:end,inward:v} = to
  const chord = distance(start,end)
  if (from.armId===to.armId || chord<.5) return
  const dx = end.x-start.x, dy = end.y-start.y
  const cross = u.x*v.y-u.y*v.x
  let a = chord/3, b = a
  if (Math.abs(cross)>.05) {
    const t = (dx*v.y-dy*v.x)/cross, s = (dx*u.y-dy*u.x)/cross
    if (t>0 && s>0) {
      const cosHalf = Math.sqrt(Math.max(0,(1-u.x*v.x-u.y*v.y)/2))
      const handle = (d: number) => Math.min(.75*chord,4*d*cosHalf/(3*(1+cosHalf)))
      a = handle(t)
      b = handle(s)
    }
  }
  return {start,end,type,control:{x:start.x+a*u.x,y:start.y+a*u.y},
    control2:{x:end.x+b*v.x,y:end.y+b*v.y}}
}

// 保存节点局部坐标，移动路口时标线同行。按弧长采样使弯道内的虚线节距稳定。
function samples(line: JunctionLine) {
  const vector = (p: Point2D) => new THREE.Vector2(p.x,p.y)
  const a = vector(line.start), b = vector(line.end)
  const curve = line.control && line.control2
    ? new THREE.CubicBezierCurve(a,vector(line.control),vector(line.control2),b)
    : line.control ? new THREE.QuadraticBezierCurve(a,vector(line.control),b) : new THREE.LineCurve(a,b)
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
    // 自动曲线按整段弧长均分虚线，首尾各有一划接到分界线。
    const cycles = line.control2 ? Math.round((polylineLength(path)-1.2)/2.4)+.5 : 0
    let arc = 0
    let last: number[] | undefined
    for (let i=0; i<path.length; i++) {
      const p = path[i]
      const a = i===path.length-1 && line.control2 ? line.control2 : path[Math.max(0,i-1)]
      const b = i===0 && line.control2 && line.control ? line.control : path[Math.min(path.length-1,i+1)]
      const span = distance(a,b)
      const step = i ? distance(path[i-1],p) : 0
      arc += step
      if (span < 1e-6) { last = undefined; continue }
      const x = origin.x+p.x, y = origin.y+p.y
      const dx = (a.y-b.y)*half/span, dy = (b.x-a.x)*half/span
      const left = height(x+dx,y+dy), right = height(x-dx,y-dy)
      // 切口或手调边界变化后不跨越空白区域连线。
      if (left === undefined || right === undefined) { last = undefined; continue }
      const row = [x+dx,left+lift,y+dy, x-dx,right+lift,y-dy]
      const phase = line.control2 ? (i-.5)*cycles/(path.length-1) : (arc-step/2)/2.4
      if (last && (line.type==='SOLID_WHITE' || phase%1 < .5)) {
        out.push(...last,...row.slice(0,3), ...row,...last.slice(3))
      }
      last = row
    }
  }
  if (!out.length) return
  return new THREE.BufferGeometry().setAttribute('position',new THREE.Float32BufferAttribute(out,3))
}

import type { MeshData, Point2D, RoadNode, RoadSegment, TangentHandleData } from '@/types/road-network'
import { cutAt, roadSections, type RoadSection } from './roadElevation'
import { distance, projectOnPolyline } from './polylineGeometry'
import { computeDefaultTangentHandles } from './tangentHandleService'
import { rampGrade, transitionLayout, transitionSurface, type Transition, type JunctionPath } from './rampTransition'
import { alignRamp, drawnRampLayout, drawnRampSurface, type DrawnRamp } from './drawnRamp'
import { isRampProfile } from '@/utils/roadProfiles'
import { lanePort, tangentArc } from './connectorGuide'

interface Arm {
  id: string
  start: boolean
  section: RoadSection
  heading: number
  width: number
  /** 两段匝道衔接时，沿离开节点方向的共同纵坡。 */
  joinGrade?: number
  ramp?: boolean
}
export interface JunctionLayout {
  // 旧工程的可识别切口只在显示和编辑副本中迁移。
  adaptedNode?: RoadNode
  transition?: Transition
  drawnRamp?: DrawnRamp
  arms: Arm[]
  vertices: Point2D[]
}
const tau = Math.PI * 2
const gap = (a: number, b: number) => (b - a + tau) % tau
const offset = (p: Point2D, angle: number, r: number) => ({
  x: p.x + r * Math.cos(angle), y: p.y + r * Math.sin(angle),
})

/** 每臂依次保存切口右端、左端、到下一臂之间的可调拐点。起始臂按连接顺序固定。 */
export function junctionLayout(node: RoadNode, segments: Map<string, RoadSegment>): JunctionLayout | null {
  if (node.connectedSegmentIds.length < 2) return null
  const paths: JunctionPath[] = []
  for (const id of node.connectedSegmentIds) {
    const seg = segments.get(id)
    if (!seg || seg.centerLine.length < 2) return null
    const sections = roadSections(seg.centerLine, seg.elevation ?? { startZ: 0, endZ: 0 })
    const length = sections[sections.length - 1].arc
    if (length < 1e-5) return null
    const start = seg.startNodeId === node.id
    const end = start ? sections[0] : sections[sections.length - 1]
    const heading = start ? Math.atan2(-end.nx, end.ny) : Math.atan2(end.nx, -end.ny)
    paths.push({ id, start, sections, length, heading, width: (seg.profile?.totalWidth ?? 8) / 2 })
  }
  const fork = transitionLayout(node,segments,paths)
  if (fork && validFan(node.position,fork.vertices)) return fork
  // 单支匝道沿主路端头继续向前时直接顺接，不能绕回主路一侧再分流。
  const extension = paths.length === 2 && Math.cos(paths[0].heading-paths[1].heading) < -.65
  const drawn = drawnRampLayout(node,segments,paths)
  if (drawn) {
    if (node.polygonVertices.length===drawn.vertices.length && !matchesLayout(node,drawn)) {
      const ordinary=!extension && ordinaryLayout(node,paths.slice())
      let old=ordinary && matchesLayout(node,ordinary) ? ordinary : undefined
      for (const version of ['u46','previous','fixed'] as const) {
        if (old) break
        const candidate=drawnRampLayout(node,segments,paths,version)
        if (candidate && matchesLayout(node,candidate)) old=candidate
      }
      if (old) {
        const adapted=carryCorners(node,node,old,drawn,old.arms.map(a=>a.id))
        if (junctionSurface(adapted,drawn)) drawn.adaptedNode=adapted
        else return old
      }
    }
    if (!extension || drawn.adaptedNode || matchesLayout(node,drawn)) return drawn
  }
  const layout = ordinaryLayout(node,paths)
  for (const arm of layout?.arms ?? []) arm.ramp = isRampProfile(segments.get(arm.id)?.profile)
  if (layout && paths.length === 2) {
    const slopes = paths.map(p => (p.sections.at(p.start ? -1 : 0)!.z-node.elevation)/p.length)
    // 只调整匝道纵坡，主路已有坡度时保留原切面。
    if (paths.some((p,i) => slopes[i] !== 0 && !isRampProfile(segments.get(p.id)?.profile))) return layout
    // 平坡交界或坡顶、坡底用水平切线。连续同向坡用调和均值，避免短边反坡。
    const [a,b] = slopes
    if (Math.abs(a+b) > 1e-8) {
      const grade = a*b < 0 ? 2*a*b/(b-a) : 0
      for (const [i,arm] of layout.arms.entries()) {
        arm.joinGrade = i === 0 ? grade : -grade
        const reach = arm.start ? arm.section.arc : paths[i].length-arm.section.arc
        arm.section.z = node.elevation + arm.joinGrade*reach
      }
    }
  }
  return layout
}

// 自动画出的导流鼻不要求对节点星形可见。检查实际铺面和切口外的车道，
// 让空间不足的绘制或调弯在写入历史前退出，不改变旧工程载入行为。
export function checkRampFit(node:RoadNode, roads:Map<string,RoadSegment>, layout=junctionLayout(node,roads),
  nodes?:ReadonlyMap<string,RoadNode>) {
  if (!layout) return
  const ramp=layout.drawnRamp
  const cuts=new Map([[node.id,layout]])
  const joined=new Map<string,RoadSection[]>()
  for (const arm of layout.arms) {
    const road=roads.get(arm.id)!
    if (!isRampProfile(road.profile)) continue
    // 两端独立铺开都能接顺，实际裁去另一端后仍可能回折。校验渲染用的同一段曲线。
    const other=nodes?.get(arm.start?road.endNodeId:road.startNodeId)
    const remote=other && junctionLayout(other,roads)
    if (other && remote) cuts.set(other.id,remote)
    const links=[ramp,remote?.drawnRamp].flatMap(r=>r?.connections.get(arm.id) ?? [])
    if (!links.length) continue
    const rows=clippedSections(road,cuts)!
    if (remote) joined.set(arm.id,rows)
    for (const [i,s] of rows.entries()) {
      const prev=rows[i-1]
      if (prev && distance(prev,s)<=arm.width*Math.hypot(prev.nx-s.nx,prev.ny-s.ny)) {
        throw new Error('匝道转弯过急，请延长匝道或减小弯度')
      }
      if (links.some(({neighbor})=>neighbor && distance(s,projectOnPolyline(s,neighbor.rows)!)<neighbor.spacing-1e-5)) {
        throw new Error('匝道间距不足，请将端点向外移或增大分叉角度')
      }
    }
  }
  if (!ramp) return
  node=layout.adaptedNode ?? node
  const mouths=ramp.mouths.map(m=>({...m,rows:joined.get(m.arm.id) ?? m.rows}))
  if (!drawnRampSurface(node,{...ramp,mouths},matchesLayout(node,layout)?layout.vertices:undefined)) {
    throw new Error('分流切口重叠或翻面，请减小弯度或延长路段')
  }
}

function ordinaryLayout(node: RoadNode, paths:JunctionPath[]): JunctionLayout | null {
  const first = paths[0].heading
  paths.sort((a, b) => gap(first, a.heading) - gap(first, b.heading))
  const n = paths.length
  const width = Math.max(...paths.map(p => p.width))
  const arms = paths.map((p, i) => {
    const angle = Math.min(gap(paths[(i+n-1)%n].heading, p.heading), gap(p.heading, paths[(i+1)%n].heading))
    // 两端都可能是路口。各端最多使用 46%，确保中间仍剩一段道路。
    const reach = Math.min(p.length * .46, Math.max(width, width / Math.tan(angle / 2)) + 3)
    const section = cutAt(p.sections, p.start ? reach : p.length - reach)
    const heading = Math.atan2(section.y - node.position.y, section.x - node.position.x)
    return { id: p.id, start: p.start, section, heading, width: p.width }
  })
  const vertices: Point2D[] = []
  for (const [i, arm] of arms.entries()) {
    const { section: s, start, heading } = arm
    const half = start ? arm.width : -arm.width
    vertices.push({ x: s.x - half*s.nx, y: s.y - half*s.ny }, { x: s.x + half*s.nx, y: s.y + half*s.ny })
    const next = arms[(i+1)%n]
    const angle = gap(heading, next.heading) / 2
    const r = (arm.width + next.width) / 2 / Math.max(.1, Math.sin(angle))
    vertices.push(offset(node.position, heading + angle, r))
  }
  return validFan(node.position, vertices) ? { arms, vertices } : null
}

export function validFan(center: Point2D, ring: Point2D[]): boolean {
  let turn = 0
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i+1)%ring.length]
    const ax = a.x-center.x, ay = a.y-center.y, bx = b.x-center.x, by = b.y-center.y
    const cross = ax*by - bx*ay
    if (!(cross > 1e-6)) return false
    turn += Math.atan2(cross, ax*bx + ay*by)
  }
  return Math.abs(turn - tau) < 1e-6
}

export function matchesLayout(node: RoadNode, layout: JunctionLayout): boolean {
  return node.polygonVertices.length === layout.vertices.length &&
    layout.vertices.every((p,i) => i%3 === 2 || distance(node.polygonVertices[i], p) < 1e-5)
}

export function junctionHandles(node: RoadNode): TangentHandleData[] {
  const defaults = computeDefaultTangentHandles(node, [])
  return defaults.map((h, i) => {
    const saved = node.tangentHandles?.[i]
    return saved && saved.length > 0 ? { ...saved, elevation: node.elevation }
      : { ...h, length: 0 }
  })
}

/** 将原有拐点相对自动边界的位移和手柄迁移到同一对相邻臂。切分后按节点侧子段匹配。 */
export function rebaseJunction(
  before: RoadNode, after: RoadNode, previous: Map<string, RoadSegment>, current: Map<string, RoadSegment>,
  replacements = new Map<string, RoadSegment[]>(),
): RoadNode {
  const old = junctionLayout(before, previous), next = junctionLayout(after, current)
  before=old?.adaptedNode ?? before
  if (old?.drawnRamp && !next?.drawnRamp && before.connectedSegmentIds.length===after.connectedSegmentIds.length &&
    before.connectedSegmentIds.every(id=>previous.get(id)?.profile===current.get(id)?.profile)) {
    throw new Error('调整后无法保留匝道切口，请减小弯度或增大分叉角度')
  }
  const result = { ...after }
  delete result.tangentHandles
  if (!next) {
    if (after.connectedSegmentIds.length >= 2 && old && matchesLayout(before, old) &&
      (before.tangentHandles || before.polygonVertices.some((v,i) => distance(v, old.vertices[i]) > 1e-6))) {
      throw new Error('新路口没有足够空间保留调整，请先重置路口形状')
    }
    return result
  }
  result.polygonVertices = next.vertices.slice()
  if (!old || !matchesLayout(before, old)) return result
  const ids = old.arms.map(a => replacements.get(a.id)?.find(s =>
    s.startNodeId === before.id || s.endNodeId === before.id)?.id ?? a.id)
  const edited=carryCorners(before,result,old,next,ids)
  if (!junctionSurface(edited, next)) throw new Error('调整后路口边界会翻面，请先重置路口形状')
  return edited
}

function carryCorners(before:RoadNode,after:RoadNode,old:JunctionLayout,next:JunctionLayout,ids:string[]) {
  const result={...after,polygonVertices:next.vertices.slice()}
  delete result.tangentHandles
  const handles = junctionHandles({ ...result, tangentHandles: undefined })
  const order=next.arms.map(a=>a.id)
  ids.forEach((id,j)=>{
    let i=order.indexOf(id)
    const end=order.indexOf(ids[(j+1)%ids.length])
    if (i<0 || end<0) return
    // 新增分支将原边拆成导流鼻和外侧渐变边，原路缘调整跟随外边。
    if ((i+1)%order.length!==end) {
      const ramp=next.drawnRamp
      if (!ramp) return
      const side=(k:number)=>ramp.corners[k]===ramp.frontCount || k===order.length-1
      while (!side(i)) {
        i=(i+1)%order.length
        if (i===end || ids.includes(order[i])) return
      }
    }
    const k = i*3+2, l = j*3+2
    const p = before.polygonVertices[l], q = old.vertices[l], r = next.vertices[k]
    result.polygonVertices[k] = { x: r.x + (p.x-q.x), y: r.y + (p.y-q.y) }
    const h = before.tangentHandles?.[l]
    if (h?.length) handles[k] = { ...h, index: k, elevation: after.elevation }
  })
  if (handles.some(h => h.length)) result.tangentHandles = handles
  return result
}

type Layouts = ReadonlyMap<string, JunctionLayout | null>

// 车头和轨迹按全段里程采样，铺装、标线和护栏再裁去节点内的部分。
export function travelSections(seg: RoadSegment, cuts: Layouts): RoadSection[] {
  const full = roadSections(seg.centerLine, seg.elevation ?? {startZ:0,endZ:0})
  const a = cuts.get(seg.startNodeId), b = cuts.get(seg.endNodeId)
  const drawnStart = a?.drawnRamp?.connections.get(seg.id)
  const drawnEnd = b?.drawnRamp?.connections.get(seg.id)
  const first = a?.arms.find(p=>p.id===seg.id), last = b?.arms.find(p=>p.id===seg.id)
  const levelStart = first?.joinGrade !== undefined || !!drawnStart || !!a?.transition?.branches.some(p=>p.id===seg.id)
  const levelEnd = last?.joinGrade !== undefined || !!drawnEnd || !!b?.transition?.branches.some(p=>p.id===seg.id)
  if (!levelStart && !levelEnd) return full
  const from = first?.section ?? full[0]
  const to = last?.section ?? full.at(-1)!
  const graded = rampGrade(full,from,to,levelStart,levelEnd,
    drawnStart?.grade ?? first?.joinGrade ?? 0,-(drawnEnd?.grade ?? last?.joinGrade ?? 0))
  const link=drawnStart ?? drawnEnd
  // 另一端未裁切时复用分口校验的平面采样，纵坡与标线仍按原里程。
  if (link && !((drawnStart && b) || (drawnEnd && a))) {
    return [...graded.filter(s=>s.arc<from.arc-1e-6),
      ...link.rows.map(s=>({...s,z:cutAt(graded,s.arc).z})),
      ...graded.filter(s=>s.arc>to.arc+1e-6)]
  }
  const frontStart=drawnStart && a?.drawnRamp?.forward
  const frontEnd=drawnEnd && b?.drawnRamp?.forward
  // 回旋匝道的两个切口很近，整段重拟合会抄近路。两端各自接回原线后，
  // 只在共用的原始采样点拼接，纵坡仍按完整里程计算。
  if (drawnStart && drawnEnd && !frontStart && !frontEnd && to.arc-from.arc>1.5*distance(from,to)) {
    const mid=(from.arc+to.arc)/2
    const left=drawnStart.rows, right=drawnEnd.rows
    const i=left.findIndex(p=>p.arc>=mid)
    const j=right.findIndex(p=>p.arc>=mid)
    if (i>0 && j>0 && left[i].arc===right[j].arc && distance(left[i],right[j])<1e-6) {
      const joined=[...left.slice(0,i),...right.slice(j)]
      return [...graded.filter(s=>s.arc<from.arc-1e-6),
        ...joined.map(s=>({...s,z:cutAt(graded,s.arc).z})),
        ...graded.filter(s=>s.arc>to.arc+1e-6)]
    }
  }
  // 长弯道两端均有切口时，保留远端已排好的渐变，再从分叉端接回原曲线。
  if ((frontStart || frontEnd) && drawnStart && drawnEnd && to.arc-from.arc>65) {
    const remote=frontStart ? drawnEnd : drawnStart
    const rows=remote.rows.map(s=>({...s,z:cutAt(graded,s.arc).z}))
    const joined=alignRamp(rows,from,to,frontStart?drawnStart.host.section:undefined,
      frontStart?undefined:drawnEnd.host.section,frontStart?drawnStart.neighbor:drawnEnd.neighbor,true)
    return [...graded.filter(s=>s.arc<from.arc-1e-6),...joined.filter(s=>s.arc>=from.arc && s.arc<=to.arc),
      ...graded.filter(s=>s.arc>to.arc+1e-6)]
  }
  return drawnStart || drawnEnd ? alignRamp(graded,from,to,
    drawnStart?.host.section,drawnEnd?.host.section,drawnStart?.neighbor ?? drawnEnd?.neighbor,
    !!(frontStart || frontEnd)) : graded
}

export function clippedSections(seg: RoadSegment, cuts: Layouts): RoadSection[] | undefined {
  const from = cuts.get(seg.startNodeId)?.arms.find(a => a.id === seg.id)?.section
  const to = cuts.get(seg.endNodeId)?.arms.find(a => a.id === seg.id)?.section
  if (!from && !to) return
  const full = travelSections(seg,cuts)
  const start = from ?? full[0], end = to ?? full[full.length-1]
  const inner = full.filter(s => s.arc > start.arc+1e-6 && s.arc < end.arc-1e-6)
  return [start, ...inner, end].map(s => ({ ...s, arc: s.arc - start.arc }))
}

/** 圆角以相邻边的切点为界。手动方向改变弧中段切线，两端位移、导数均为零。 */
function fillet(a: Point2D, p: Point2D, b: Point2D, h: TangentHandleData, z: number) {
  const incoming = Math.atan2(p.y-a.y, p.x-a.x), outgoing = Math.atan2(b.y-p.y, b.x-p.x)
  const delta = Math.atan2(Math.sin(outgoing-incoming), Math.cos(outgoing-incoming))
  const tangent = Math.abs(Math.tan(delta / 2))
  const trim = Math.min(.85 * Math.min(distance(a,p), distance(p,b)), h.length * tangent)
  if (trim < 1e-4 || tangent < 1e-5) {
    // 丁字路背面的共线边没有圆弧，仍允许手动调整切线和高度。
    const span = Math.min(h.length, .8*distance(a,p), .8*distance(p,b))
    if (span < .001) return [{ ...p, z }]
    return Array.from({ length: 13 }, (_, i) => {
      const t = i/12, q = offset(p, incoming, (2*t-1)*span)
      const w = 32*t*t*(1-t)*(1-t)*(t-.5)*span
      return { x: q.x+(h.direction.x-Math.cos(incoming))*w, y: q.y+(h.direction.z-Math.sin(incoming))*w, z: z+h.direction.y*w }
    })
  }
  const radius = trim / tangent
  const normal = incoming + Math.sign(delta)*Math.PI/2
  const center = offset(offset(p, incoming, -trim), normal, radius)
  const mid = incoming + delta/2
  return Array.from({ length: 13 }, (_, i) => {
    const t = i/12, q = offset(center, normal + Math.PI + delta*t, radius)
    const w = 16*t*t*(1-t)*(1-t)*(t-.5)*radius*Math.abs(delta)
    return {
      x: q.x + (h.direction.x - Math.cos(mid))*w,
      y: q.y + (h.direction.z - Math.sin(mid))*w,
      z: z + h.direction.y*w,
    }
  })
}

// 沿两端道路的切向收边。曲线必须留在切口之间的扇区，且不允许反向三角形。
function automaticCorner(center: Point2D, a: Point2D, b: Point2D, left: Arm, right: Arm) {
  if (left.ramp || right.ramp) {
    const from = { ...lanePort(left.section,0,left.start), point:a }
    const to = { ...lanePort(right.section,0,right.start), point:b }
    // 外弧绕过节点时可能切掉扇形中心，逐步减小圆角，保留与两侧共边的直线。
    for (const ratio of [1,.85,.7,.5,.3]) {
      const curve = tangentArc(from,to,false,ratio)
      if (!curve || curve.length>distance(a,b)*2) break
      const count = Math.min(128,Math.max(40,Math.ceil(curve.length/.35)))
      const points = Array.from({length:count-1},(_,j)=>curve.sample((j+1)/count))
      if (insideSector(center,[a,...points,b])) return points
    }
  }
  const handle = (p: Point2D, arm: Arm, side: number) => {
    // 宽窄路相交时，短边的手柄不能越过转角，否则路缘会回折到外侧右转道。
    const sign = arm.start ? 1 : -1
    const span = side*sign*((a.x-b.x)*arm.section.ny-(a.y-b.y)*arm.section.nx)
    const d = Math.min(distance(a,b)*.46, distance(center,arm.section)*.52,
      span>0 ? span*.65 : Infinity) * sign
    const v = {x:-arm.section.ny*d, y:arm.section.nx*d}
    // 环形匝道在切口前就可能转过径向。此时让控制点退回本侧径线，防止翻面。
    if (side*((p.x-center.x)*v.y-(p.y-center.y)*v.x) <= 0) {
      return {x:.65*p.x+.35*center.x,y:.65*p.y+.35*center.y}
    }
    return {x:p.x+v.x, y:p.y+v.y}
  }
  const c = handle(a,left,1), d = handle(b,right,-1)
  const points = Array.from({length:11},(_,i) => {
    const t = (i+1)/12, u = 1-t
    return {
      x: u**3*a.x+3*u*u*t*c.x+3*u*t*t*d.x+t**3*b.x,
      y: u**3*a.y+3*u*u*t*c.y+3*u*t*t*d.y+t**3*b.y,
      z: left.section.z*u+right.section.z*t,
    }
  })
  if (insideSector(center,[a,...points,b])) return points
}

function insideSector(center:Point2D, arc:Point2D[]) {
  return arc.slice(1).every((q,i) =>
    (arc[i].x-center.x)*(q.y-center.y)-(arc[i].y-center.y)*(q.x-center.x) > 1e-5)
}

export function junctionSurface(node: RoadNode, layout: JunctionLayout): MeshData | null {
  if (layout.adaptedNode && !matchesLayout(node,layout)) node=layout.adaptedNode
  const vertices = node.polygonVertices
  if (!matchesLayout(node, layout)) return null
  if (layout.drawnRamp) return drawnRampSurface(node,layout.drawnRamp,layout.vertices)
  if (!validFan(node.position, vertices)) return null
  if (layout.transition) return transitionSurface(layout.transition)
  const ring = []
  for (const [i, arm] of layout.arms.entries()) {
    const k = i*3
    const p = vertices[k+2], h = node.tangentHandles?.[k+2]
    ring.push({ ...vertices[k], z: arm.section.z }, { ...vertices[k+1], z: arm.section.z })
    if (h?.length) ring.push(...fillet(vertices[k+1], p, vertices[(k+3)%vertices.length], h, node.elevation))
    else if (!node.tangentHandles?.length && distance(p,layout.vertices[k+2]) < 1e-6) {
      const corner = automaticCorner(node.position, vertices[k+1],vertices[(k+3)%vertices.length],
        arm,layout.arms[(i+1)%layout.arms.length])
      ring.push(...(corner ?? [{ ...p, z: node.elevation }]))
    } else ring.push({ ...p, z: node.elevation })
  }
  if (!validFan(node.position, ring) || !ring.every(p => Number.isFinite(p.z))) return null
  const points = [{ ...node.position, z: node.elevation }, ...ring]
  return {
    positions: new Float32Array(points.flatMap(p => [p.x, p.z, p.y])),
    indices: new Uint32Array(ring.flatMap((_,i) => [0, 1+(i+1)%ring.length, i+1])),
    normals: new Float32Array(points.length*3),
    uvs: new Float32Array(points.flatMap(p => [(p.x-node.position.x)/10, (p.y-node.position.y)/10])),
  }
}

import { ShapeUtils, Vector2 } from 'three'
import type { MeshData, Point2D, RoadNode, RoadSegment } from '@/types/road-network'
import { cutAt, type RoadSection } from './roadElevation'
import type { JunctionLayout } from './junctionGeometry'
import type { JunctionPath } from './rampTransition'
import { isRampProfile } from '@/utils/roadProfiles'
import { distance, projectOnPolyline } from './polylineGeometry'

type Arm = JunctionLayout['arms'][number]
type PavedPoint = Point2D & {z:number}
interface Neighbor {
  rows: RoadSection[]
  spacing: number
}
export interface DrawnRamp {
  trunk: Arm
  opposite?: Arm
  branches: Arm[]
  ring: PavedPoint[]
  spine?: RoadSection[]
  grade: number
  neighbors: Map<string,Neighbor>
}

const ease = (t:number)=>t*t*(3-2*t)
const across = (p:RoadSection,d:number)=>({x:p.x+p.nx*d,y:p.y+p.ny*d,z:p.z})
const oriented = (arm:Arm,forward:boolean,arc:number)=>{
  const s=arm.section, sign=arm.start===forward?1:-1
  return {...s,arc,nx:s.nx*sign,ny:s.ny*sign}
}
function grade(path:JunctionPath) {
  return (path.start?1:-1)*(path.sections.at(-1)!.z-path.sections[0].z)/path.length
}

// 两切面间用三次 Hermite 曲线接顺主线。纵断面经过节点，接回两侧原纵坡。
function mainSpine(a:RoadSection,b:RoadSection,back:number,front:number,z:number) {
  const length=back+front, ga=(z-a.z)/back, gb=(b.z-z)/front
  const g=ga*gb>0 ? 2*ga*gb/(ga+gb) : 0
  // 给凹入的导流鼻留出最后一排独立三角形。
  const step=Math.min(2,length/4)
  const count=Math.max(8,Math.ceil((length-step)/.9))
  const rows=[a]
  for (let i=1;i<=count;i++) {
    const arc=(length-step)*i/count, t=arc/length, u=1-t
    const pos=(p:number,q:number,v:number,w:number)=>p+(q-p)*ease(t)+length*t*u*(u*v-t*w)
    const dir=(p:number,q:number,v:number,w:number)=>6*t*u*(q-p)/length+u*(1-3*t)*v+t*(3*t-2)*w
    const dx=dir(a.x,b.x,a.ny,b.ny), dy=dir(a.y,b.y,-a.nx,-b.nx)
    const norm=Math.hypot(dx,dy)||1
    const h=arc-back
    const height=h<0 ? z+h*(ga+(g-ga)*(arc/back)**2) : z+h*(gb+(g-gb)*(1-h/front)**2)
    rows.push({x:pos(a.x,b.x,a.ny,b.ny),y:pos(a.y,b.y,-a.nx,-b.nx),z:height,
      nx:-dy/norm,ny:dx/norm,arc})
  }
  return [...rows,b]
}

/** 在主路真实切面外排布分口，从内到外累计各匝道的全宽和导流鼻间距。 */
export function drawnRampLayout(node:RoadNode, roads:Map<string,RoadSegment>, paths:JunctionPath[]): JunctionLayout | undefined {
  const ramps = paths.filter(p=>isRampProfile(roads.get(p.id)!.profile))
  const main = paths.filter(p=>!ramps.includes(p))
  if (!ramps.length || !main.length || main.length>2) return
  if (main.some(p=>p.width!==main[0].width || p.width<=Math.max(...ramps.map(r=>r.width)) ||
    (roads.get(p.id)!.profile?.lanes?.length ?? 0)<2)) return
  const origin = node.position
  const sample = (p:JunctionPath,reach:number)=>cutAt(p.sections,p.start?reach:p.length-reach)
  const probes = ramps.map(p=>sample(p,Math.min(40,p.length*.7)))
  const along = (p:Point2D,angle:number)=>(p.x-origin.x)*Math.cos(angle)+(p.y-origin.y)*Math.sin(angle)
  const [front,back] = main.sort((a,b)=>along(probes[0],b.heading)-along(probes[0],a.heading))
  const theta = front.heading
  if (back && Math.cos(theta-back.heading)>-.65) return
  const reach = Math.min(front.width*.8,front.length*.4,...probes.map(p=>along(p,theta)*.55))
  if (reach<2) return
  const arm = (p:JunctionPath,d:number):Arm=>({
    id:p.id,start:p.start,heading:p.heading,width:p.width,section:sample(p,d),
  })
  const trunk = arm(front,reach)
  const run = back ? Math.min(back.length*.45,front.width*1.8) : 0
  const opposite = back && arm(back,run)
  const head = oriented(trunk,true,reach+run)
  const spine = opposite && mainSpine(oriented(opposite,false,0),head,run,reach,node.elevation)
  const slope = grade(front)
  const at = (x:number,y:number)=>{
    const p=across(head,y)
    return {x:p.x+head.ny*x,y:p.y-head.nx*x,z:head.z+slope*x}
  }
  const branches:Arm[] = []
  const neighbors=new Map<string,Neighbor>()
  const inner=new Map<number,{rows:RoadSection[],width:number}>()
  const trunkRows=front.start ? [trunk.section,...front.sections.filter(s=>s.arc>trunk.section.arc)]
    : [...front.sections.filter(s=>s.arc<trunk.section.arc),trunk.section]
  const mouths = [{arm:trunk,offset:0}]
  const ordered = ramps.map((p,i)=>{
    const q=probes[i]
    const base=sample(front,Math.min(front.length,along(q,theta)))
    const lateral=(q.x-base.x)*head.nx+(q.y-base.y)*head.ny
    return {p,lateral,angle:Math.atan2(Math.abs(lateral),along(q,theta))}
  }).sort((a,b)=>a.angle-b.angle || a.p.id.localeCompare(b.p.id))
  let low=-trunk.width, high=trunk.width
  for (const [i,{p,lateral}] of ordered.entries()) {
    if (Math.abs(lateral)<.1) return
    const offset=lateral<0 ? low-p.width-1.8 : high+p.width+1.8
    if (lateral<0) low=offset-p.width
    else high=offset+p.width
    const branch = arm(p,Math.min(p.length*.4,Math.hypot(reach,offset)))
    const sign = p.start ? 1 : -1
    branch.section = {...branch.section,...at(0,offset),nx:head.nx*sign,ny:head.ny*sign}
    branch.heading = Math.atan2(-head.nx,head.ny)
    branches.push(branch)
    mouths.push({arm:branch,offset})
    const side=Math.sign(offset)
    const adjacent=inner.get(side) ?? {rows:trunkRows,width:trunk.width}
    const neighbor={rows:adjacent.rows,spacing:p.width+adjacent.width}
    neighbors.set(p.id,neighbor)
    // 下一条匝道以已经接顺的内侧道路为界，避免两条独立渐变在切口外再次相交。
    if (ordered.slice(i+1).some(o=>Math.sign(o.lateral)===side)) {
      const a=p.start?branch.section:p.sections[0], b=p.start?p.sections.at(-1)!:branch.section
      const rows=alignRamp(p.sections,a,b,p.start?trunk.section:undefined,p.start?undefined:trunk.section,neighbor)
      inner.set(side,{rows:rows.filter(s=>s.arc>=a.arc && s.arc<=b.arc),width:p.width})
    }
  }
  mouths.sort((a,b)=>a.offset-b.offset)
  const arms = mouths.map(m=>m.arm)
  if (opposite) arms.push(opposite)
  const vertices:Point2D[] = [], ring:PavedPoint[] = []
  const push=(...points:PavedPoint[])=>vertices.push(...points.map(({x,y})=>({x,y})))
  function corner(a:PavedPoint,b:PavedPoint,curve:(t:number)=>PavedPoint,mid=curve(.5)) {
    push(a,b,mid)
    ring.push(a,b)
    for (let i=1;i<24;i++) ring.push(curve(i/24))
  }
  for (const [i,{arm,offset}] of mouths.entries()) {
    const a = at(0,offset-arm.width), b = at(0,offset+arm.width)
    const next = mouths[i+1]
    if (next) {
      const radius = (next.offset-next.arm.width-offset-arm.width)/2
      corner(a,b,t=>at(-radius*Math.sin(Math.PI*t),offset+arm.width+radius*(1-Math.cos(Math.PI*t))),
        at(0,offset+arm.width+radius))
    } else if (!spine) {
      const radius = (high-low)/2
      corner(a,b,t=>at(-radius*Math.sin(Math.PI*t),(high+low)/2+radius*Math.cos(Math.PI*t)))
    } else {
      const side=(s:RoadSection,start:number,end:number)=>across(s,start+(end-start)*ease(s.arc/head.arc))
      const mid=cutAt(spine,head.arc/2)
      // 保存的控制点按半程取值，两侧轮廓与车道线使用同一组纵断面。
      push(a,b,side(mid,trunk.width,high))
      push(across(spine[0],trunk.width),across(spine[0],-trunk.width),side(mid,-trunk.width,low))
      ring.push(a,b,...spine.slice(0,-1).reverse().map(s=>side(s,trunk.width,high)),
        ...spine.slice(0,-1).map(s=>side(s,-trunk.width,low)))
    }
  }
  return {arms,vertices,drawnRamp:{trunk,opposite,branches,ring,spine,grade:slope,neighbors}}
}

/** 贯通段按同里程左右两点成带，避免跨弯坡长三角切穿标线。仅凹鼻与端头单独剖分。 */
export function drawnRampSurface(node:RoadNode, ramp:DrawnRamp): MeshData {
  const ring=ramp.ring, n=ring.length
  const points = [{...node.position,z:node.elevation},...ring]
  const steps=(ramp.spine?.length ?? 1)-1
  const cap=ring.slice(0,steps ? n-2*steps+1 : n)
  if (steps) cap.push(ring[n-1])
  const faces = ShapeUtils.triangulateShape(cap.map(p=>new Vector2(Math.fround(p.x),Math.fround(p.y))),[])
  const index=(i:number)=>steps && i===cap.length-1 ? n : i+1
  const indices=faces.flatMap(([a,b,c])=>[index(a),index(c),index(b)])
  for (let i=1;i<steps;i++) {
    const lo=n+1-i, hi=n-2*steps+i
    indices.push(lo-1,hi,lo,lo-1,hi+1,hi)
  }
  return {
    positions:new Float32Array(points.flatMap(p=>[p.x,p.z,p.y])),
    indices:new Uint32Array(indices),
    normals:new Float32Array(points.length*3),
    uvs:new Float32Array(points.flatMap(p=>[p.x/10,p.y/10])),
  }
}

// 小夹角的相邻曲线即使两端分开，中段也可能靠得太近。按内侧道路包络外推，
// 对所需位移做带下界的平滑，固定首尾切面和切向。
function separate(curve:RoadSection[],neighbor:Neighbor) {
  const n=curve.length-1
  const offsets=curve.map(p=>{
    const q=projectOnPolyline(p,neighbor.rows)!
    const d=distance(p,q)||1e-6
    return {x:(p.x-q.x)/d,y:(p.y-q.y)/d,min:Math.max(0,neighbor.spacing+.8-d)}
  })
  if (!offsets.some(p=>p.min>0)) return
  const shift=offsets.map((p,i)=>i && i<n?p.min:0)
  for (let pass=0;pass<24;pass++) {
    const prev=shift.slice()
    for (let i=1;i<n;i++) {
      const t=i/n
      shift[i]=Math.max(offsets[i].min,((prev[i-1]+prev[i+1])/2)*Math.min(1,10*t,10*(1-t)))
    }
  }
  for (let i=1;i<n;i++) {
    curve[i].x+=offsets[i].x*shift[i]
    curve[i].y+=offsets[i].y*shift[i]
  }
  for (let i=1;i<n;i++) {
    const a=curve[i-1],b=curve[i+1],span=distance(a,b)||1
    curve[i].nx=(a.y-b.y)/span
    curve[i].ny=(b.x-a.x)/span
  }
}

/** 切口沿主路切向起步，三次曲线接回原匝道。保留原里程和另一端位置、方向。 */
export function alignRamp(rows:RoadSection[], from:RoadSection, to:RoadSection, start?:RoadSection, end?:RoadSection,
  neighbor?:Neighbor) {
  const length = to.arc-from.arc
  let a = from, b = to
  let limit = Infinity
  if (!start || !end) {
    const trunk = (start ?? end)!
    const port = start ? from : to
    const side = Math.sign((port.x-trunk.x)*port.nx+(port.y-trunk.y)*port.ny)
    const nx = side*port.nx, ny = side*port.ny
    const clearance = (p:Point2D)=>(p.x-port.x)*nx+(p.y-port.y)*ny
    // 小角度匝道需要更长的渐变。原中心线离开路肩后再接回，控制点也须留在路肩外。
    for (let span=30;span<length;span+=Math.max(2,length/128)) {
      const p = cutAt(rows,start ? from.arc+span : to.arc-span)
      if (clearance(p)<Math.min(6,.12*span)) continue
      if (neighbor && distance(p,projectOnPolyline(p,neighbor.rows)!)<neighbor.spacing+2.5) continue
      if (start) b=p
      else a=p
      break
    }
    const target = start ? b : a
    const outward = (start ? 1 : -1)*(target.ny*nx-target.nx*ny)
    if (outward>1e-5) limit=Math.max(0,clearance(target)+.6)/outward
  }
  const handle = Math.hypot(b.x-a.x,b.y-a.y)*.36
  const ha = start ? handle : Math.min(handle,limit)
  const hb = end ? handle : Math.min(handle,limit)
  const count = Math.min(512,Math.max(20,Math.ceil((b.arc-a.arc)/.8)))
  const curve = Array.from({length:count+1},(_,i)=>{
    if (!i) return a
    if (i===count) return b
    const t=i/count, u=1-t, arc=a.arc+(b.arc-a.arc)*t
    const position = (p:number,q:number,v:number,w:number)=>
      p+(q-p)*t*t*(3-2*t)+3*u*t*(ha*v*u-hb*w*t)
    const tangent = (p:number,q:number,v:number,w:number)=>
      2*u*t*(q-p)+ha*u*(1-3*t)*v+hb*t*(3*t-2)*w
    const dx=tangent(a.x,b.x,a.ny,b.ny), dy=tangent(a.y,b.y,-a.nx,-b.nx)
    const norm=Math.hypot(dx,dy)||1
    return {arc,x:position(a.x,b.x,a.ny,b.ny),y:position(a.y,b.y,-a.nx,-b.nx),
      nx:-dy/norm,ny:dx/norm,z:cutAt(rows,arc).z}
  })
  if (neighbor && !(start && end)) separate(curve,neighbor)
  return [...rows.filter(s=>s.arc<a.arc-1e-6),...curve,...rows.filter(s=>s.arc>b.arc+1e-6)]
}

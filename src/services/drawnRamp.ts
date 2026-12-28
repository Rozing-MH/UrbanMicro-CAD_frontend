import { ShapeUtils, Vector2 } from 'three'
import type { MeshData, Point2D, RoadNode, RoadSegment } from '@/types/road-network'
import { cutAt, type RoadSection } from './roadElevation'
import type { JunctionLayout } from './junctionGeometry'
import type { JunctionPath } from './rampTransition'
import { isRampProfile } from '@/utils/roadProfiles'

type Arm = JunctionLayout['arms'][number]
export interface DrawnRamp {
  trunk: Arm
  opposite?: Arm
  branches: Arm[]
  ring: Point2D[]
}

/** 手绘匝道的中心线从主路中心出发，先在路肩外给它留出独立的全宽切口。 */
export function drawnRampLayout(node:RoadNode, roads:Map<string,RoadSegment>, paths:JunctionPath[]): JunctionLayout | undefined {
  if (paths.length>4) return
  const ramps = paths.filter(p=>isRampProfile(roads.get(p.id)!.profile))
  const main = paths.filter(p=>!ramps.includes(p))
  if (!ramps.length || ramps.length>2 || !main.length || main.length>2) return
  if (main.some(p=>p.width!==main[0].width || p.width<=Math.max(...ramps.map(r=>r.width)) ||
    (roads.get(p.id)!.profile?.lanes?.length ?? 0)<2)) return
  const origin = node.position
  const sample = (p:JunctionPath,reach:number)=>cutAt(p.sections,p.start?reach:p.length-reach)
  const probes = ramps.map(p=>sample(p,Math.min(40,p.length*.7)))
  const along = (p:Point2D,angle:number)=>(p.x-origin.x)*Math.cos(angle)+(p.y-origin.y)*Math.sin(angle)
  const [front,back] = main.sort((a,b)=>along(probes[0],b.heading)-along(probes[0],a.heading))
  const theta = front.heading
  if (back && Math.cos(theta-back.heading)>-.9999) return
  const reach = Math.min(front.width*.8,front.length*.4,...probes.map(p=>along(p,theta)*.55))
  if (reach<2) return
  const nx = -Math.sin(theta), ny = Math.cos(theta)
  const at = (x:number,y:number)=>({x:origin.x+ny*x+nx*y,y:origin.y-nx*x+ny*y})
  const arm = (p:JunctionPath,d:number):Arm=>({
    id:p.id,start:p.start,heading:p.heading,width:p.width,section:sample(p,d),
  })
  const trunk = arm(front,reach)
  const opposite = back && arm(back,Math.min(back.length*.45,front.width*1.8))
  // 主线自身在切口内弯折或变坡时由普通路口处理。
  for (const p of opposite ? [trunk,opposite] : [trunk]) {
    if (Math.abs(along(p.section,theta+Math.PI/2))>1e-5 ||
      Math.abs(p.section.z-node.elevation)>1e-5 || Math.abs(p.section.nx*ny-p.section.ny*nx)>1e-5) return
  }
  const branches:Arm[] = []
  const mouths = [{arm:trunk,offset:0}]
  for (const [i,p] of ramps.entries()) {
    const lateral = along(probes[i],theta+Math.PI/2)
    const side = Math.sign(lateral)
    if (Math.abs(lateral)<.1 || mouths.some(m=>Math.sign(m.offset)===side)) return
    const offset = side*(front.width+p.width+1.8)
    const branch = arm(p,Math.min(p.length*.4,Math.hypot(reach,offset)))
    const sign = p.start ? 1 : -1
    branch.section = {...branch.section,...at(reach,offset),z:node.elevation,nx:nx*sign,ny:ny*sign}
    branch.heading = theta
    branches.push(branch)
    mouths.push({arm:branch,offset})
  }
  mouths.sort((a,b)=>a.offset-b.offset)
  const arms = mouths.map(m=>m.arm)
  if (opposite) arms.push(opposite)
  const vertices:Point2D[] = [], ring:Point2D[] = []
  const low = mouths[0].offset-mouths[0].arm.width
  const high = mouths.at(-1)!.offset+mouths.at(-1)!.arm.width
  function corner(a:Point2D,b:Point2D,curve:(t:number)=>Point2D,steps=24) {
    vertices.push(a,b,curve(.5))
    ring.push(a,b)
    for (let i=1;i<steps;i++) ring.push(curve(i/steps))
  }
  // 切口之间收圆形成导流鼻。端头绕过节点，贯通主线从另一侧平滑加宽。
  for (const [i,{arm,offset}] of mouths.entries()) {
    const a = at(reach,offset-arm.width), b = at(reach,offset+arm.width)
    const next = mouths[i+1]
    if (next) {
      const radius = (next.offset-next.arm.width-offset-arm.width)/2
      corner(a,b,t=>at(reach-radius*Math.sin(Math.PI*t),offset+arm.width+radius*(1-Math.cos(Math.PI*t))))
      // 编辑器只持久化切口间的控制点，鼻尖退入铺面后不能再用作扇形顶点。
      vertices[vertices.length-1] = at(reach,offset+arm.width+radius)
    } else if (!opposite) {
      const radius = (high-low)/2
      corner(a,b,t=>at(reach-radius*Math.sin(Math.PI*t),(high+low)/2+radius*Math.cos(Math.PI*t)))
    } else {
      const x = along(opposite.section,theta)
      const ease = (t:number)=>t*t*(3-2*t)
      // 未加宽的直边只取首尾，否则旋转并转成单精度后会出现零面积或反向的细三角形。
      corner(a,b,t=>at(reach+(x-reach)*t,high+(front.width-high)*ease(t)),high===front.width?1:24)
      corner(at(x,front.width),at(x,-front.width),t=>at(x+(reach-x)*t,-front.width+(low+front.width)*ease(t)),
        low===-front.width?1:24)
    }
  }
  return {arms,vertices,drawnRamp:{trunk,opposite,branches,ring}}
}

/** 导流鼻是凹边界，不能从节点中心做三角扇。顶点 0 仍留给路缘和编辑轮廓。 */
export function drawnRampSurface(node:RoadNode, ramp:DrawnRamp): MeshData {
  const points = [node.position,...ramp.ring]
  const faces = ShapeUtils.triangulateShape(ramp.ring.map(p=>new Vector2(Math.fround(p.x),Math.fround(p.y))),[])
  return {
    positions:new Float32Array(points.flatMap(p=>[p.x,node.elevation,p.y])),
    indices:new Uint32Array(faces.flatMap(([a,b,c])=>[a+1,c+1,b+1])),
    normals:new Float32Array(points.length*3),
    uvs:new Float32Array(points.flatMap(p=>[p.x/10,p.y/10])),
  }
}

/** 切口沿主路切向起步，三次曲线接回原匝道。保留原里程和另一端位置、方向。 */
export function alignRamp(rows:RoadSection[], from:RoadSection, to:RoadSection, start?:RoadSection, end?:RoadSection) {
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
  return [...rows.filter(s=>s.arc<a.arc-1e-6),...curve,...rows.filter(s=>s.arc>b.arc+1e-6)]
}

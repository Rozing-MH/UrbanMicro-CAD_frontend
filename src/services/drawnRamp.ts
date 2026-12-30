import { ShapeUtils, Vector2 } from 'three'
import type { MeshData, Point2D, RoadNode, RoadSegment } from '@/types/road-network'
import { cutAt, type RoadSection } from './roadElevation'
import type { JunctionLayout } from './junctionGeometry'
import type { JunctionPath } from './rampTransition'
import { isRampProfile, laneLayout } from '@/utils/roadProfiles'
import { distance, projectOnPolyline } from './polylineGeometry'
import { polylineSelfIntersects } from './drawingInteractionService'
import { rampBiarc } from './rampBiarc'

type Arm = JunctionLayout['arms'][number]
type PavedPoint = Point2D & {z:number}
interface Neighbor {
  rows: RoadSection[]
  spacing: number
  halfWidth: number
  gap: number
}
interface Mouth {
  arm: Arm
  offset: number
  rows: RoadSection[]
}
export interface DrawnRamp {
  trunk: Arm
  opposite?: Arm
  /** 主路到此为止，前方切口全是匝道。spine 从主路指向匝道。 */
  forward?: boolean
  branches: Arm[]
  ring: PavedPoint[]
  corners: number[]
  mouths: Mouth[]
  laneEdges?: {left:number,right:number}[]
  spine?: RoadSection[]
  frontCount: number
  connections: Map<string,{branch:Arm,host:Arm,grade:number,neighbor?:Neighbor,rows:RoadSection[]}>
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
  // 切口附近也按相同间距采样，避免两米长的封口弦把短渐变截成折角。
  const count=Math.max(20,2*Math.ceil(length/.8))
  const rows=[a]
  for (let i=1;i<count;i++) {
    const t=i/count,u=1-t,arc=length*t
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

type Probe = {path:JunctionPath,point:Point2D}
const sample = (p:JunctionPath,reach:number)=>cutAt(p.sections,p.start?reach:p.length-reach)
const arm = (p:JunctionPath,d:number):Arm=>({
  id:p.id,start:p.start,heading:p.heading,width:p.width,section:sample(p,d),
})
function along(origin:Point2D,p:Point2D,heading:number) {
  return (p.x-origin.x)*Math.cos(heading)+(p.y-origin.y)*Math.sin(heading)
}

// 每端按离开节点的方向独立放置切口。端内从右到左排列，恰好组成逆时针外轮廓。
function rampEnd(origin:Point2D,host:JunctionPath,probes:Probe[],reach:number,gap:number,
  connections:DrawnRamp['connections']) {
  const trunk=arm(host,reach)
  const head=oriented(trunk,true,0)
  const slope=grade(host)
  const at = (x:number,y:number)=>{
    const p=across(head,y)
    return {x:p.x+head.ny*x,y:p.y-head.nx*x,z:head.z+slope*x}
  }
  const inner=new Map<number,{rows:RoadSection[],width:number}>()
  const trunkRows=host.start ? [trunk.section,...host.sections.filter(s=>s.arc>trunk.section.arc)]
    : [...host.sections.filter(s=>s.arc<trunk.section.arc),trunk.section]
  const mouths:Mouth[] = [{arm:trunk,offset:0,rows:trunkRows}]
  const ordered = probes.map(({path:p,point:q})=>{
    const advance=along(origin,q,host.heading)
    const base=sample(host,Math.min(host.length,advance))
    const lateral=(q.x-base.x)*head.nx+(q.y-base.y)*head.ny
    return {p,lateral,angle:Math.atan2(Math.abs(lateral),advance)}
  }).sort((a,b)=>a.angle-b.angle || a.p.id.localeCompare(b.p.id))
  let low=-trunk.width, high=trunk.width
  let peak=0
  for (const {p,lateral} of ordered) {
    if (Math.abs(lateral)<.1) return
    const offset=lateral<0 ? low-p.width-gap : high+p.width+gap
    if (lateral<0) low=offset-p.width
    else high=offset+p.width
    const branch = arm(p,Math.min(p.length*.4,Math.hypot(reach,offset)))
    const sign = p.start ? 1 : -1
    branch.section = {...branch.section,...at(0,offset),nx:head.nx*sign,ny:head.ny*sign}
    branch.heading = Math.atan2(-head.nx,head.ny)
    const side=Math.sign(offset)
    const adjacent=inner.get(side) ?? {rows:trunkRows,width:trunk.width}
    const neighbor={rows:adjacent.rows,spacing:p.width+adjacent.width,halfWidth:p.width,gap}
    // 下一条匝道以已经接顺的内侧道路为界，避免两条独立渐变在切口外再次相交。
    const a=p.start?branch.section:p.sections[0], b=p.start?p.sections.at(-1)!:branch.section
    const rows=alignRamp(p.sections,a,b,p.start?trunk.section:undefined,p.start?undefined:trunk.section,neighbor)
      .filter(s=>s.arc>=a.arc && s.arc<=b.arc)
    peak=Math.max(peak,bendRatio(rows,p.width))
    mouths.push({arm:branch,offset,rows})
    connections.set(p.id,{branch,host:trunk,grade:slope,neighbor,rows})
    inner.set(side,{rows,width:p.width})
  }
  mouths.sort((a,b)=>a.offset-b.offset)
  return {trunk,mouths,at,low,high,reach,peak}
}

type RampEnd=NonNullable<ReturnType<typeof rampEnd>>

// 主路端头向前分叉。所有匝道共用一条切线，按前探点的方位排序，反画只改变车流方向。
function forwardEnd(host:JunctionPath,ramps:JunctionPath[],gap:number,connections:DrawnRamp['connections']) {
  const back=rampEnd(sample(host,0),host,[],Math.min(host.width*1.8,host.length*.4),gap,connections)!
  const base=sample(host,0), sign=host.start?-1:1
  const nx=sign*base.nx,ny=sign*base.ny
  const heading=Math.atan2(-nx,ny)
  const reach=Math.min(1.4*host.width,...ramps.map(p=>p.length*.3))
  const at=(x:number,y:number)=>({x:base.x+(reach+x)*ny+y*nx,y:base.y-(reach+x)*nx+y*ny,z:base.z})
  const direction=(path:JunctionPath)=>{
    const q=sample(path,Math.min(40,path.length*.7))
    return Math.atan2((q.x-base.x)*nx+(q.y-base.y)*ny,along(base,q,heading))
  }
  const high=ramps.reduce((sum,p)=>sum+p.width,0)+(ramps.length-1)*gap/2
  let edge=-high
  const mouths:Mouth[]=[]
  for (const path of ramps.slice().sort((a,b)=>direction(a)-direction(b))) {
    const offset=edge+path.width
    edge+=2*path.width+gap
    const branch=arm(path,reach)
    branch.heading=heading
    branch.section={...branch.section,...at(0,offset),nx:path.start?nx:-nx,ny:path.start?ny:-ny}
    const prev=mouths.at(-1)
    const neighbor=prev && {rows:prev.rows,spacing:prev.arm.width+path.width,halfWidth:path.width,gap}
    const a=path.start?branch.section:path.sections[0], b=path.start?path.sections.at(-1)!:branch.section
    const rows=alignRamp(path.sections,a,b,path.start?base:undefined,path.start?undefined:base,neighbor,true)
      .filter(s=>s.arc>=a.arc && s.arc<=b.arc)
    connections.set(path.id,{branch,host:back.trunk,grade:0,neighbor,rows})
    mouths.push({arm:branch,offset,rows})
  }
  const head={...at(0,0),nx,ny,arc:reach+back.reach}
  const spine=mainSpine(oriented(back.trunk,false,0),head,back.reach,reach,base.z)
  return {back,front:{mouths,at,low:-high,high,reach},spine}
}

/** 单臂端头或贯通主路。按前探点在两条主路切向的投影分组，反向绘制不改变去向。 */
export function drawnRampLayout(node:RoadNode, roads:Map<string,RoadSegment>, paths:JunctionPath[],
  version:'current'|'u46'|'previous'|'fixed'='current'): JunctionLayout | undefined {
  const fixed=version==='fixed'
  // 从实际铺面外缘起算，主路人行道和路肩已包含在半幅宽度中。
  const gap=version==='current' ? .3 : 1.8
  const ramps=paths.filter(p=>isRampProfile(roads.get(p.id)!.profile))
  const main=paths.filter(p=>!ramps.includes(p))
  if (!ramps.length || !main.length || main.length>2) return
  if (main.some(p=>(roads.get(p.id)!.profile?.lanes?.length ?? 0)<2)) return
  if (main.length===2 && Math.cos(main[0].heading-main[1].heading)>-.65) return
  const connections:DrawnRamp['connections']=new Map()
  const forward=main.length===1 && ramps.length>=2 && ramps.every(p=>Math.cos(p.heading-main[0].heading)<-.65)
  if (forward && version==='current') {
    const {front,back,spine}=forwardEnd(main[0],ramps,gap,connections)
    return assemble(roads,connections,front,back.trunk,back,spine,true)
  }
  if (forward && ramps.length===2) return
  const origin=node.position
  const groups=main.map(host=>({host,probes:[] as Probe[]}))
  for (const path of ramps) {
    const point=sample(path,Math.min(40,path.length*.7))
    const score=(i:number)=>along(origin,point,main[i].heading)
    const group=groups[main.length===2 && score(1)>score(0)?1:0]
    if (path.width>=group.host.width) return
    group.probes.push({path,point})
  }
  if (!groups[0].probes.length) groups.reverse()
  const both=groups.length===2 && groups[1].probes.length>0
  const width=Math.max(...main.map(p=>p.width))
  // 贯通直路只向没有分口的一侧延长渐变，不挤占匝道回弯空间。
  const extend=(version==='current' || version==='u46') && main.length===2 && !both &&
    main.every(p=>p.sections.length===2) && Math.cos(main[0].heading-main[1].heading)<-.9999
  function build({host,probes}:typeof groups[number]) {
    // 两端都有导流鼻时，给中间变宽段留出距离，同时保留各匝道接回原线的空间。
    const short=(p:JunctionPath)=>!fixed && p.length<width*3
    const reach=probes.length
      ? Math.min(width*(both ? 1.6 : .8),host.length*.4,
        ...probes.map(({point,path})=>{
          const advance=along(origin,point,host.heading)
          // 短匝道可能两端都要分口，不能把纵向空间都分给两端的主线。
          const reserve=short(path) ? width/2 : 0
          return Math.max(.35,(advance-reserve)*(both ? .72 : .55))
        }))
      : Math.min(host.length*.45,width*(extend || ramps.some(short) ? 3 : 1.8))
    if (reach<.35) return
    const end=rampEnd(origin,host,probes,reach,gap,connections)
    if (!end || fixed || reach<=.35 || end.peak<=.65) return end
    // 在原切口放不下整幅道路时，把切口退向节点，给短弯留出纵向空间。
    const alternate:DrawnRamp['connections']=new Map()
    const earlier=rampEnd(origin,host,probes,.35,gap,alternate)
    if (earlier && earlier.peak<end.peak) {
      for (const [id,link] of alternate) connections.set(id,link)
      return earlier
    }
    return end
  }
  const front=build(groups[0]), back=groups[1] && build(groups[1])
  if (!front || (groups[1] && !back)) return
  const trunk=front.trunk
  const spine=back && mainSpine(oriented(back.trunk,false,0),oriented(trunk,true,front.reach+back.reach),
    back.reach,front.reach,node.elevation)
  return assemble(roads,connections,front,trunk,back,spine,false)
}

type MouthGroup=Pick<RampEnd,'mouths'|'at'|'high'|'low'>
function assemble(roads:Map<string,RoadSegment>,connections:DrawnRamp['connections'],front:MouthGroup,
  trunk:Arm,back:RampEnd|undefined,spine:RoadSection[]|undefined,forward:boolean):JunctionLayout {
  const opposite=forward ? undefined : back?.trunk
  const vertices:Point2D[]=[], ring:PavedPoint[]=[], corners:number[]=[]
  const push=(...points:PavedPoint[])=>vertices.push(...points.map(({x,y})=>({x,y})))
  let frontCount=0
  function appendEnd({mouths,at,low,high}:MouthGroup,side?:{mid:PavedPoint,points:PavedPoint[]}) {
    for (const [i,{arm,offset}] of mouths.entries()) {
      const a=at(0,offset-arm.width), b=at(0,offset+arm.width)
      const next=mouths[i+1]
      ring.push(a,b)
      corners.push(ring.length)
      if (!next && side) {
        if (!frontCount) frontCount=ring.length
        push(a,b,side.mid)
        ring.push(...side.points)
        continue
      }
      const radius=next ? (next.offset-next.arm.width-offset-arm.width)/2 : (high-low)/2
      const center=next ? offset+arm.width+radius : (high+low)/2
      // 导流鼻凹入铺面，端头绕过节点闭合。保留旧自动控制点位置。
      push(a,b,at(next?0:-radius,center))
      for (let j=1;j<24;j++) {
        const angle=Math.PI*j/24
        ring.push(at(-radius*Math.sin(angle),center+(next?-1:1)*radius*Math.cos(angle)))
      }
    }
  }
  if (back && spine) {
    const side=(start:number,end:number,reverse:boolean)=>{
      const length=spine.at(-1)!.arc
      const edge=(s:RoadSection)=>across(s,start+(end-start)*ease(s.arc/length))
      const points=spine.slice(1,-1).map(edge)
      return {mid:edge(cutAt(spine,length/2)),points:reverse?points.reverse():points}
    }
    // 背向切口的局部右侧对应整段的左侧。
    appendEnd(front,side(-back.low,front.high,true))
    appendEnd(back,side(-back.high,front.low,false))
  } else appendEnd(front)
  const branches=Array.from(connections.values(),c=>c.branch)
  const mouths=front.mouths.concat(back?.mouths ?? [])
  const limits=(a:Arm,forward:boolean)=>{
    const {start,end}=laneLayout(roads.get(a.id)!.profile)
    return a.start===forward ? [start,end] : [-end,-start]
  }
  const [lo,hi]=forward ? [front.low,front.high] : limits(trunk,true)
  const [fromLo,fromHi]=forward ? limits(trunk,false) : opposite ? limits(opposite,false) : [lo,hi]
  const laneEdges=spine?.map(s=>{
    const t=ease(s.arc/spine.at(-1)!.arc)
    return {left:fromHi+(hi-fromHi)*t,right:fromLo+(lo-fromLo)*t}
  })
  return {arms:mouths.map(m=>m.arm),vertices,
    drawnRamp:{trunk,opposite,forward,branches,ring,corners,mouths,spine,laneEdges,frontCount,connections}}
}

// 在原有圆鼻、端盖和渐变边上叠加拐点位移与切线。权重及一阶导数在切口处都为零。
function adjustedRing(node:RoadNode,ramp:DrawnRamp,vertices:Point2D[]) {
  const {corners,spine}=ramp
  const ring=ramp.ring.slice()
  for (const [i,first] of corners.entries()) {
    const k=3*i+2, p=node.polygonVertices[k], q=vertices[k], h=node.tangentHandles?.[k]
    if (!h?.length && distance(p,q)<1e-6) continue
    const end=corners[i+1]===undefined ? ring.length : corners[i+1]-2
    const a=ring[first-1], b=ring[end%ring.length]
    const span=distance(a,b)
    const side=spine && (first===ramp.frontCount || end===ring.length)
    const scale=h?.length ? Math.min(span,2*h.length) : 0
    // 圆鼻宽度由两切面固定，半径手柄只改变凹入深度，不能平移切口。
    const depth=h?.length && !side && i<corners.length-1
      ? Math.max(-span/4,Math.min(span/4,h.length-span/2)) : 0
    for (let j=first;j<end;j++) {
      const n=j-first+1
      const t=n/(end-first+1)
      const weight=16*t*t*(1-t)*(1-t), v=ring[j]
      const tangent=scale*(t-.5)
      ring[j]={
        x:v.x+weight*(p.x-q.x-depth*(b.y-a.y)/span+tangent*((h?.direction.x ?? 0)-(b.x-a.x)/span)),
        y:v.y+weight*(p.y-q.y+depth*(b.x-a.x)/span+tangent*((h?.direction.z ?? 0)-(b.y-a.y)/span)),
        z:v.z+weight*tangent*(h?.direction.y ?? 0),
      }
      // 即使轮廓没有自交，也不能把路缘拖进主路的行车道。
      if (side && ramp.laneEdges) {
        const left=first===ramp.frontCount
        const index=left ? spine.length-1-n : n
        const row=spine[index], bounds=ramp.laneEdges[index]
        const d=(ring[j].x-row.x)*row.nx+(ring[j].y-row.y)*row.ny
        if (left ? d<bounds.left-1e-5 : d>bounds.right+1e-5) return null
      }
    }
  }
  return ring
}

// 切口从外环中移除，沿每条路的两侧走一圈。可检出回头弯的内缘自交、
// 支路之间穿插，以及手调边缘越过切口后侵入车道的情况。
function crossesRoad(ramp:DrawnRamp,ring:PavedPoint[]) {
  const outline:Point2D[]=[]
  for (const [i,{arm,rows}] of ramp.mouths.entries()) {
    const start=ramp.corners[i],end=ramp.corners[i+1] ?? ring.length+2
    const sign=arm.start?1:-1
    const outward=arm.start?rows:rows.slice().reverse()
    for (const s of outward) outline.push(across(s,-sign*arm.width))
    for (let j=outward.length-1;j>=0;j--) outline.push(across(outward[j],sign*arm.width))
    for (let j=start;j<end-2;j++) outline.push(ring[j])
  }
  return polylineSelfIntersects(outline,true)
}

/** 中间按里程逐排成带，独立剖分两端凹鼻，禁止长三角形跨越整个变坡区。 */
export function drawnRampSurface(node:RoadNode, ramp:DrawnRamp, vertices?:Point2D[]): MeshData | null {
  const {spine,frontCount}=ramp
  const ring=vertices ? adjustedRing(node,ramp,vertices) : ramp.ring
  if (!ring || ring.some(p=>![p.x,p.y,p.z].every(Number.isFinite)) || polylineSelfIntersects(ring,true)) return null
  if (crossesRoad(ramp,ring)) return null
  const points=[{...node.position,z:node.elevation},...ring]
  const indices:number[]=[]
  function cap(ids:number[]) {
    const polygon=ids.map(i=>new Vector2(Math.fround(points[i].x),Math.fround(points[i].y)))
    for (const [a,b,c] of ShapeUtils.triangulateShape(polygon,[])) indices.push(ids[a],ids[c],ids[b])
  }
  const ids=ring.map((_,i)=>i+1)
  if (!spine) cap(ids)
  else {
    const steps=spine.length-1, n=ring.length
    // 端部约两米单独剖分，包住凹鼻，保留两侧渐变的全部采样点。
    const depth=Math.min(Math.floor(steps/3),Math.ceil(2/spine[1].arc))
    const last=ramp.branches.some(b=>ramp.connections.get(b.id)!.host===ramp.opposite)?steps-depth:steps-1
    cap([...ids.slice(-depth),...ids.slice(0,frontCount+depth)])
    cap(ids.slice(frontCount+last-1,n-last+1))
    for (let i=depth;i<last;i++) {
      const lo=n+1-i, hi=frontCount+i
      indices.push(lo-1,hi,lo,lo-1,hi+1,hi)
    }
  }
  if (indices.length!==(ring.length-2)*3) return null
  const p=new Float32Array(points.flatMap(p=>[p.x,p.z,p.y]))
  for (let i=0;i<indices.length;i+=3) {
    const a=indices[i]*3,b=indices[i+1]*3,c=indices[i+2]*3
    if ((p[b+2]-p[a+2])*(p[c]-p[a]) <= (p[b]-p[a])*(p[c+2]-p[a+2])) return null
  }
  return {
    positions:p,
    indices:new Uint32Array(indices),
    normals:new Float32Array(points.length*3),
    uvs:new Float32Array(points.flatMap(p=>[p.x/10,p.y/10])),
  }
}

// 小夹角的相邻曲线即使两端分开，中段也可能靠得太近。按内侧道路包络外推，
// 对所需位移做带下界的平滑，固定首尾切面和切向。
function separate(curve:RoadSection[],neighbor:Neighbor) {
  const n=curve.length-1
  // 允许短弯在接近既有端点时渐收余量，不能把倒数第二排推出去再折回端点。
  const gap=(p:RoadSection)=>Math.max(.1,Math.min(.8,distance(p,projectOnPolyline(p,neighbor.rows)!)-neighbor.spacing))
  const startGap=gap(curve[0]),endGap=gap(curve[n])
  // 窄分口从共同切向逐渐放开，避免第一排就被推离相邻路缘。
  const marginAt=(d:number,initial:number)=>neighbor.gap<.8 && initial<=neighbor.gap+1e-5
    ? initial+(.8-initial)*ease(Math.min(1,d/30)) : initial+.05*d
  const offsets=curve.map(p=>{
    const q=projectOnPolyline(p,neighbor.rows)!
    const d=distance(p,q)||1e-6
    const margin=Math.min(.8,marginAt(distance(p,curve[0]),startGap),marginAt(distance(p,curve[n]),endGap))
    return {x:(p.x-q.x)/d,y:(p.y-q.y)/d,min:Math.max(0,neighbor.spacing+margin-d)}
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

// 半幅宽度与局部转弯半径之比。达到 1 时，内侧边缘会停滞或反向。
function bendRatio(rows:RoadSection[],width:number) {
  let peak=0
  for (let i=1;i<rows.length;i++) {
    const a=rows[i-1],b=rows[i]
    peak=Math.max(peak,width*Math.hypot(a.nx-b.nx,a.ny-b.ny)/Math.max(1e-8,distance(a,b)))
  }
  return peak
}

/** 切口沿主路切向起步，三次曲线接回原匝道。保留原里程和另一端位置、方向。 */
export function alignRamp(rows:RoadSection[], from:RoadSection, to:RoadSection, start?:RoadSection, end?:RoadSection,
  neighbor?:Neighbor,forward=false) {
  const length = to.arc-from.arc
  let a = from, b = to
  let limit = Infinity
  if (forward && (!start || !end)) {
    // 只替换切口附近的线位，弯匝道的远端仍沿用户绘制的采样点行驶。
    const span=30
    if (rows.length>2 && length>span+5) {
      if (start) b=cutAt(rows,from.arc+span)
      else a=cutAt(rows,to.arc-span)
    }
  } else if (!start || !end) {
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
    if (outward>1e-5) {
      const lateral=clearance(target)
      // 保留一部分横向位移给前半弯，避免先向主路内侧探入再被间距约束推回。
      const narrow=neighbor && neighbor.gap<.8 && lateral>0
      limit=Math.max(0,narrow ? .8*lateral : lateral+.6)/outward
    }
  }
  const handle = distance(a,b)*.36
  const ha = start ? handle : Math.min(handle,limit)
  const hb = end ? handle : Math.min(handle,limit)
  const count = Math.min(512,Math.max(32,Math.ceil((b.arc-a.arc)/.8)))
  let curve = Array.from({length:count+1},(_,i)=>{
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
      nx:-dy/norm,ny:dx/norm,z:0}
  })
  if (neighbor) {
    if (!(start && end)) separate(curve,neighbor)
    const peak=bendRatio(curve,neighbor.halfWidth)
    if (peak>.65) {
      const arcs=rampBiarc(a,b,neighbor.halfWidth,
        s=>distance(s,projectOnPolyline(s,neighbor.rows)!)>neighbor.spacing+.1,!!start && !!end)
      if (arcs && bendRatio(arcs,neighbor.halfWidth)<peak) curve=arcs
    }
  }
  for (let i=1;i<curve.length-1;i++) curve[i].z=cutAt(rows,curve[i].arc).z
  return [...rows.filter(s=>s.arc<a.arc-1e-6),...curve,...rows.filter(s=>s.arc>b.arc+1e-6)]
}

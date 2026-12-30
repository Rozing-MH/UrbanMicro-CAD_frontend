import * as THREE from 'three'
import { stopEdges } from '@/services/crosswalks'
import type { LaneMarkingType } from '@/types/traffic-rule'
import type { DividerRule } from '@/services/dividerRanges'
import { buildMarkingSpecs, DASH_GAP, DASH_LENGTH, MARKING_WIDTH } from './roadMarkings'
import { approachPlan, laneLayout } from './roadProfiles'
import type { JunctionLayout } from '@/services/junctionGeometry'
import type { DrawnRamp } from '@/services/drawnRamp'
import { lanePort, tangentArc } from '@/services/connectorGuide'
import { cutAt, type RoadSection } from '@/services/roadElevation'
import type { RoadNode, RoadSegment } from '@/types/road-network'

export function interval(sections: RoadSection[], from: number, to: number) {
  return [cutAt(sections,from), ...sections.filter(s => s.arc > from && s.arc < to), cutAt(sections,to)]
}

/** 只给信控入口画停止线。以切口为零点，短段两端各自最多占用半段。 */
export function stopLine(seg: RoadSegment, sections: RoadSection[], start: boolean, crossing = false) {
  const length = sections[sections.length-1].arc
  const edges = stopEdges(length,crossing)
  if (!edges) return
  const slice = start ? interval(sections, edges.near, edges.far)
    : interval(sections, length - edges.far, length - edges.near)
  const { centers,order,medianIndex } = laneLayout(seg.profile)
  const positions: number[] = [], indices: number[] = []
  seg.profile.lanes.forEach((lane,i) => {
    if (lane.direction === (start ? 'FORWARD' : 'BACKWARD')) return
    // 相邻进口车道共用一条连续停止线，仅在道路边缘和分隔带一侧退让。
    const half = (step:number)=>{
      const next = seg.profile.lanes[i+step]
      const joined = next && next.direction!==(start?'FORWARD':'BACKWARD') && Math.max(i,i+step)!==medianIndex
      return lane.width/2-(joined ? 0 : .16)
    }
    const base = positions.length/3
    for (const [j,s] of slice.entries()) {
      for (const d of [centers[i]+half(order),centers[i]-half(-order)]) {
        positions.push(s.x+s.nx*d,s.z+.034,s.y+s.ny*d)
      }
      if (j) {
        const a = base+2*j
        indices.push(a-2,a,a-1, a-1,a,a+1)
      }
    }
  })
  if (!positions.length) return
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(positions,3))
  geometry.setIndex(indices)
  return geometry
}

/** 对向路臂的分向线延伸至路口内。每一划都落在切口与中心组成的同一块坡面三角形上。 */
export function guideLines(node: RoadNode, layout: JunctionLayout, segments: Map<string,RoadSegment>) {
  const positions: number[] = []
  if (layout.arms.length < 3) return
  for (const arm of layout.arms) {
    const {section:s, heading} = arm
    if (!layout.arms.some(other => Math.cos(heading-other.heading) < -.9)) continue
    const {profile} = segments.get(arm.id)!
    // 偏心路口两端的分隔带错位，向节点中心延长会穿过左转道。
    if (approachPlan(profile)) continue
    const split = profile.lanes.findIndex((l,i,lanes) => i > 0 && l.direction !== lanes[i-1].direction)
    if (split < 1) continue
    const {centers, medianWidth, order} = laneLayout(profile)
    const offset = centers[split] - order*(profile.lanes[split].width+medianWidth)/2
    const {position:p, elevation} = node
    const dx = s.x+s.nx*offset-p.x, dy = s.y+s.ny*offset-p.y
    const length = Math.hypot(dx,dy)
    const point = (arc: number, side: number) => {
      const t = arc/length
      // 限制宽度，避免越出三角形的两条径向边。
      const d = side*Math.min(.075,t*(arm.width-Math.abs(offset)))
      return [p.x+t*dx+s.nx*d, elevation+t*(s.z-elevation)+.03, p.y+t*dy+s.ny*d]
    }
    for (let end=length-.35; end>1.8; end-=2.4) {
      const start = Math.max(1,end-1.2)
      const a = point(start,-1), b = point(start,1), c = point(end,-1), d = point(end,1)
      positions.push(...a,...b,...c,...c,...b,...d)
    }
  }
  if (!positions.length) return
  return new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(positions,3))
}

type Arm = JunctionLayout['arms'][number]
export type MarkingOverrides = (segmentId:string) => ReadonlyMap<number,DividerRule> | undefined

// 两臂平行顺接时，等宽分隔带连续铺设。存在偏移时与分道线共用横向渐变。
export function medianShift(layout:JunctionLayout, roads:Map<string,RoadSegment>) {
  if (layout.arms.length!==2) return
  const [a,b] = layout.arms
  const p = a.section, q = b.section
  const length = Math.hypot(q.x-p.x,q.y-p.y)
  if (!length || layout.drawnRamp) return
  const nx = (p.y-q.y)/length, ny = (q.x-p.x)/length
  function center(arm:Arm) {
    const profile = roads.get(arm.id)!.profile
    const sign = arm.section.nx*nx+arm.section.ny*ny
    const type=profile.median?.type
    if ((type!=='GRASS' && type!=='CONCRETE') || type!==roads.get(a.id)!.profile.median?.type || Math.abs(sign)<.99999) return
    const {medianCenter,medianWidth} = laneLayout(profile)
    return {offset:medianCenter*Math.sign(sign),width:medianWidth}
  }
  const start = center(a), end = center(b)
  if (!start?.width || start.width!==end?.width) return
  const shift = end.offset-start.offset
  if (shift ? p.z!==q.z : roads.get(a.id)!.profile.id!==roads.get(b.id)!.profile.id) return
  return {nx,ny,length,start:start.offset,shift,at:(t:number)=>shift*t*t*(3-2*t)}
}

// 两个切口统一到从 a 走向 b 的法向。只匹配实际重合的边界，不在车道增减处凭空添线。
function boundaries(arm:Arm, entering:boolean, seg:RoadSegment, overrides:MarkingOverrides) {
  const sign = arm.start === entering ? -1 : 1
  const {medianWidth,medianCenter,start} = laneLayout(seg.profile)
  const custom = overrides(seg.id)
  return buildMarkingSpecs(seg.profile).map(({offset,kind,laneIndex})=>{
    const inset = kind==='WHITE_SOLID' ? (offset===start ? 1 : -1) :
      kind==='YELLOW_SOLID' && medianWidth ? Math.sign(offset-medianCenter) : 0
    const rule = laneIndex===undefined ? undefined : custom?.get(laneIndex)
    const edge = arm.section.arc/seg.length
    const style = rule?.markingRanges?.find(r=>r.start<=edge && edge<=r.end)?.type ?? rule?.markingType
    const fallback:LaneMarkingType = kind==='WHITE_DASHED' ? 'DASHED_WHITE' :
      kind==='YELLOW_SOLID' ? 'SOLID_YELLOW' : 'SOLID_WHITE'
    return {kind,laneIndex,offset:sign*(offset+inset*MARKING_WIDTH/2),style:style ?? fallback}
  })
}

type Boundary=ReturnType<typeof boundaries>[number]

// 同一行驶方向的两组分界线都由内向外编号，跳过专用转向道。
function approachPairs(a:Arm,b:Arm,from:Boundary[],to:Boundary[],roads:Map<string,RoadSegment>) {
  const pairs=new Map<Boundary,Boundary>()
  function dividers(arm:Arm,lines:Boundary[],forward:boolean,incoming:boolean) {
    const {profile}=roads.get(arm.id)!
    const plan=approachPlan(profile)
    const sorted=lines.filter(l=>l.kind==='WHITE_DASHED' && l.laneIndex!==undefined &&
      (profile.lanes[l.laneIndex].direction==='FORWARD')===(arm.start!==incoming))
      .sort((p,q)=>forward?p.offset-q.offset:q.offset-p.offset)
    if (!incoming || !plan || arm.start!==plan.atStart) return sorted
    return sorted.filter((_,i)=>plan.turns[i]?.includes('STRAIGHT') && plan.turns[i+1]?.includes('STRAIGHT'))
  }
  for (const forward of [true,false]) {
    const start=dividers(a,from,forward,forward),end=dividers(b,to,forward,!forward)
    start.forEach((line,i)=>{ if (end[i]) pairs.set(line,end[i]) })
  }
  return pairs
}

// 偏心断面按分向线划分两侧，沿行驶方向从内向外编号。
function sideLines(lines:Boundary[]) {
  const yellow=lines.filter(l=>l.kind==='YELLOW_SOLID')
  const center=yellow.length ? yellow.reduce((sum,l)=>sum+l.offset,0)/yellow.length : 0
  return (side:number,kind:Boundary['kind'])=>lines.filter(l=>l.kind===kind && (l.offset-center)*side>0)
    .sort((l,r)=>side*(l.offset-r.offset))
}

// 变宽段以分向线为基准，从内向外配对。实际分出匝道的外道由导流线接续。
function taperPairs(from:Boundary[],to:Boundary[],diverted?:ReadonlySet<number>) {
  const pairs=new Map<Boundary,Boundary>()
  const start=sideLines(from),end=sideLines(to)
  for (const side of [-1,1]) {
    const yellowA=start(side,'YELLOW_SOLID')[0],yellowB=end(side,'YELLOW_SOLID')[0]
    if (yellowA && yellowB) pairs.set(yellowA,yellowB)
    const a=start(side,'WHITE_SOLID')[0],b=end(side,'WHITE_SOLID')[0]
    if (!a || !b) continue
    const first=start(side,'WHITE_DASHED'),last=end(side,'WHITE_DASHED')
    if (diverted?.has(side)) {
      // 匝道外缘由 junctionWalks 沿真实轮廓铺设，不能把宽端外缘斜拉到窄端。
      for (let k=0;k<Math.min(first.length,last.length);k++) pairs.set(first[k],last[k])
      continue
    }
    pairs.set(a,b)
    for (let k=0;k<Math.max(first.length,last.length);k++) {
      pairs.set(first[k] ?? {...last[k],offset:a.offset},last[k] ?? {...first[k],offset:b.offset})
    }
  }
  return pairs
}

// 按实际三角面插值，手调分口与凹入的导流鼻不能按中心扇形估高。
export function junctionHeight(surface:THREE.BufferGeometry) {
  const pos = surface.getAttribute('position')
  const index=surface.index
  const count=index ? index.count/3 : pos.count-1
  return (x:number,y:number) => {
    for (let k=0;k<count;k++) {
      const origin=index?.getX(k*3) ?? 0
      const i=index?.getX(k*3+1) ?? k+1, j=index?.getX(k*3+2) ?? (k+1)%count+1
      const x0=pos.getX(origin), y0=pos.getZ(origin), z0=pos.getY(origin)
      const ax=pos.getX(i)-x0, ay=pos.getZ(i)-y0, bx=pos.getX(j)-x0, by=pos.getZ(j)-y0
      const det=ax*by-ay*bx
      if (Math.abs(det)<1e-9) continue
      const u=((x-x0)*by-(y-y0)*bx)/det, v=(ax*(y-y0)-ay*(x-x0))/det
      if (u>=-1e-5 && v>=-1e-5 && u+v<=1.00001) return z0+u*(pos.getY(i)-z0)+v*(pos.getY(j)-z0)
    }
  }
}

// 以切口为终点画导流区。纵向坐标沿主路，横向坐标沿切面，标线贴合实际铺面。
function rampGuides(ramp:DrawnRamp,roads:Map<string,RoadSegment>,overrides:MarkingOverrides,
  height:ReturnType<typeof junctionHeight>,white:number[],yellow:number[]) {
  const spine=ramp.spine
  if (!spine) return
  const length=spine.at(-1)!.arc, half=MARKING_WIDTH/2
  const ease=(t:number)=>t*t*(3-2*t)
  const mix=(a:number,b:number,t:number)=>a+(b-a)*ease(t)
  const point=(s:number,d:number)=>{
    const row=cutAt(spine,s)
    // 与最终顶点缓冲使用同一精度，斜切口处舍入后也要留在铺面上。
    const x=Math.fround(row.x+row.nx*d),y=Math.fround(row.y+row.ny*d),z=height(x,y)
    return z===undefined ? undefined : [x,z+.035,y]
  }
  function quad(out:number[],s:number,d:number,t:number,e:number,w:number,across=false) {
    const ds=across?w:0, dd=across?0:w
    const a=point(s-ds,d-dd),b=point(s+ds,d+dd),c=point(t-ds,e-dd),f=point(t+ds,e+dd)
    if (a && b && c && f) out.push(...a,...b,...c,...c,...b,...f)
  }
  function stripe(from:number,to:number,at:(s:number)=>number,style:LaneMarkingType) {
    if (style==='NONE') return
    const out=style.includes('YELLOW') ? yellow : white
    const dash=style.startsWith('DASHED')
    for (let s=from;s<to;s+=dash?4:length) {
      const end=dash?Math.min(to,s+2):to
      for (let k=s;k<end-1e-6;k+=.4) {
        const next=Math.min(end,k+.4)
        for (const delta of style.includes('DOUBLE')?[-.16,.16]:[0]) {
          quad(out,k,at(k)+delta,next,at(next)+delta,half)
        }
      }
    }
  }
  // 同向分流的 V 形尖端朝向来车，对向分隔区用黄色斜纹。
  function island(from:number,to:number,left:(s:number)=>number,right:(s:number)=>number,
    opposing:boolean,outward:boolean) {
    const style=opposing?'SOLID_YELLOW':'SOLID_WHITE'
    stripe(from,to,left,style)
    stripe(from,to,right,style)
    for (let s=from+.85;s<to-.65;s+=1.45) {
      const lo=left(s)+half,hi=right(s)-half
      if (hi-lo<.32) continue
      if (opposing) quad(yellow,s,lo,s+.5,right(s+.5)-half,.105,true)
      else {
        const tip=s+(outward?-.48:.48)
        const mid=(left(tip)+right(tip))/2
        quad(white,s,lo,tip,mid,.105,true)
        quad(white,s,hi,tip,mid,.105,true)
      }
    }
  }
  const {trunk,mouths}=ramp
  if (!ramp.forward) {
    if (!ramp.opposite) return
    const diverted=new Set<number>()
    const from=sideLines(boundaries(ramp.opposite,true,roads.get(ramp.opposite.id)!,overrides))
    const to=sideLines(boundaries(trunk,false,roads.get(trunk.id)!,overrides))
    for (const host of [trunk,ramp.opposite]) {
      const index=mouths.findIndex(m=>m.arm===host)
      const front=host===trunk
      for (const side of [-1,1]) {
        const group:typeof mouths=[]
        for (let i=index+side;mouths[i] && ramp.connections.get(mouths[i].arm.id)?.host===host;i+=side) group.push(mouths[i])
        if (!group.length) continue
        const m=group[0]
        const dir=front?side:-side
        const edge=(s:number)=>{
          const bounds=ramp.laneEdges!
          const key=dir>0?'left':'right'
          return mix(bounds[0][key],bounds.at(-1)![key],s/length)-dir*half
        }
        const distance=Math.min(12,length*.3)
        const end=front?length:0
        const width=Math.abs(m.offset)-m.arm.width+half-dir*edge(end)
        // 车道数恰好守恒时，宽端分道线直达导流鼻，再分成主路和匝道的两条边线。
        // 两个切口的横向坐标相反，统一沿 spine 处理，汇流与分流共用同一组几何。
        const wide=(front?from:to)(dir,'WHITE_DASHED')
        const narrow=(front?to:from)(dir,'WHITE_DASHED')
        const extra=wide.slice(narrow.length)
        const lanes=group.reduce((n,{arm})=>n+roads.get(arm.id)!.profile.lanes.length,0)
        if (extra.length===lanes && lanes>0 && width>0) {
          diverted.add(dir)
          const tip=front?length-distance:distance
          const blend=(a:number,b:number)=>(s:number)=>mix(a,b,front?s/length:1-s/length)
          let inner=edge(end), k=0
          for (const {arm,offset} of group) {
            const center=(front?1:-1)*offset
            const source=extra[k++]
            const at=blend(source.offset,inner)
            const gap=center-dir*(arm.width-half)-inner
            const outer=(s:number)=>at(s)+gap*ease(1-Math.abs(s-end)/distance)
            stripe(front?0:tip,front?tip:length,at,source.style)
            island(front?tip:0,front?length:tip,dir>0?at:outer,dir>0?outer:at,false,arm.start===front)
            // 每支匝道先接导流鼻，再接内部车道分界。下一支从这支的外缘起算。
            const branch=roads.get(arm.id)!
            for (const line of boundaries(arm,!front,branch,overrides)) {
              if (line.kind!=='WHITE_DASHED') continue
              const start=extra[k++]
              const guide=blend(start.offset,center+line.offset)
              stripe(0,length/2,guide,front?start.style:line.style)
              stripe(length/2,length,guide,front?line.style:start.style)
            }
            inner=center+dir*(arm.width-half)
          }
          continue
        }
        // 等宽主路的匝道从路肩渐入，保留主线外缘的虚实线转换。
        if (width<.8 || distance<3) continue
        const outer=(s:number)=>edge(s)+dir*width*ease(1-Math.abs(s-end)/distance)
        island(front?length-distance:0,front?length:distance,dir>0?edge:outer,dir>0?outer:edge,false,m.arm.start===front)
      }
    }
    return diverted
  }

  const lines=boundaries(trunk,true,roads.get(trunk.id)!,overrides).sort((a,b)=>a.offset-b.offset)
  const median=lines.filter(l=>l.kind==='YELLOW_SOLID')
  const middle=median.length ? (median[0].offset+median.at(-1)!.offset)/2 : 0
  const branches=mouths.filter(m=>m.arm!==trunk)
  const split=branches.findIndex(m=>m.arm.start)
  const ordered=split>0 && branches.slice(split).every(m=>m.arm.start)
  const gap=(i:number)=>{
    const a=branches[i-1],b=branches[i]
    const left=a.offset+a.arm.width,right=b.offset-b.arm.width
    return {offset:(left+right)/2,halfGap:(right-left)/2}
  }
  // 只有来去两组相邻时，黄线才延续到对应分口。全进或全出时在上游收尖。
  if (median.length===2) {
    const end=ordered?length:length*.42
    const target=ordered ? gap(split) : {offset:middle,halfGap:0}
    const boundary=(side:number)=>(s:number)=>mix(median[side<0?0:1].offset,
      target.offset+side*(target.halfGap+half),s/end)
    island(0,end,boundary(-1),boundary(1),true,true)
  }
  // 同一方向从中央向路缘匹配，车道数不等时只延长已有的线，避免跨过分隔带。
  for (const side of [-1,1]) {
    const incoming=lines.filter(l=>l.kind==='WHITE_DASHED' && (l.offset-middle)*side>0)
    const targets:{offset:number,style:LaneMarkingType,halfGap:number,outward:boolean}[]=[]
    for (const [i,{arm,offset}] of branches.entries()) {
      const add=(d:number,style:LaneMarkingType,halfGap=0)=>{
        const group=ordered ? (arm.start?1:-1) : (d<middle-1e-6?-1:1)
        if (group===side) targets.push({offset:d,style,halfGap,outward:arm.start})
      }
      if (i && !(ordered && i===split)) {
        const nose=gap(i)
        add(nose.offset,'DASHED_WHITE',nose.halfGap)
      }
      for (const line of boundaries(arm,false,roads.get(arm.id)!,overrides)) {
        if (line.kind==='WHITE_DASHED') add(offset+line.offset,line.style)
      }
    }
    // 没有成组的对向切口时从外缘配对，中央新增的鼻尖从黄线收束之后起画。
    const order=ordered ? side : -side
    incoming.sort((a,b)=>order*(a.offset-b.offset))
    targets.sort((a,b)=>order*(a.offset-b.offset))
    for (const [i,target] of targets.entries()) {
      const line=incoming[i]
      const at=(s:number)=>mix(line?.offset ?? target.offset,target.offset,s/length)
      const start=line?0:length*.48
      const tip=length-Math.min(13,length*.44)
      if (target.halfGap>0) {
        stripe(start,tip,at,line?.style ?? target.style)
        const margin=(s:number)=>{
          const t=(s-tip)/(length-tip)
          return half+target.halfGap*ease(t)+.52*Math.sin(Math.PI*t)**2
        }
        island(tip,length,s=>at(s)-margin(s),s=>at(s)+margin(s),false,target.outward)
      } else {
        stripe(start,length/2,at,line?.style ?? target.style)
        stripe(length/2,length,at,target.style)
      }
    }
    for (const line of incoming.slice(targets.length)) stripe(0,length*.38,()=>line.offset,line.style)
  }
}

/** 普通路口留短虚线引导，双臂顺接还原分向线和路缘线。 */
export function junctionDividers(layout:JunctionLayout, surface:THREE.BufferGeometry,
  roads:Map<string,RoadSegment>, overrides:MarkingOverrides) {
  const fork = layout.transition
  const drawn = layout.drawnRamp
  const arms = fork ? [fork.entry,fork.through] : drawn ? (drawn.opposite ? [drawn.opposite,drawn.trunk] : []) : layout.arms
  const crossing = arms.length>2
  const taper = medianShift(layout,roads)
  const height = fork ? () => fork.entry.section.z : junctionHeight(surface)
  const white:number[] = [], yellow:number[] = []
  const diverted=drawn && rampGuides(drawn,roads,overrides,height,white,yellow)
  for (const [i,a] of arms.entries()) for (const b of arms.slice(i+1)) {
    const bend = !crossing && a.ramp && b.ramp && a.start!==b.start
      ? tangentArc(lanePort(a.section,0,a.start),lanePort(b.section,0,b.start)) : undefined
    if (!fork && !bend && Math.cos(a.heading-b.heading) > (crossing ? -.94 : -.65)) continue
    const from = boundaries(a,true,roads.get(a.id)!,overrides)
    const to = boundaries(b,false,roads.get(b.id)!,overrides)
    // 五进三出的进口 1、2、4 道直行，依次衔接对面三道。两条虚线绕过中间左转道。
    // 断面序号从出口最外侧起，出口分界 0、1 对应进口分界 5、3。
    const fiveToThree = crossing && [a,b].every(arm=>{
      const profile = roads.get(arm.id)!.profile
      return arm.start && profile.id==='viaduct-approach' && profile.lanes.length===8
    })
    const p=a.section, q=b.section
    const length=bend?.length ?? drawn?.spine?.at(-1)?.arc ?? Math.hypot(p.x-q.x,p.y-q.y)
    if (length<.3) continue
    const sa=a.start ? -1 : 1, sb=b.start ? 1 : -1
    const offsetCrossing=crossing && [a,b].some(arm=>approachPlan(roads.get(arm.id)!.profile))
    const pairs=offsetCrossing ? approachPairs(a,b,from,to,roads) : drawn && taperPairs(from,to,diverted)
    for (const line of pairs?.keys() ?? from) {
      // 渐变区已有黄线、外缘与分岔线，横向路口保留原有中心导向线。
      if ((fork || crossing) && line.kind!=='WHITE_DASHED') continue
      if (line.kind==='WHITE_SOLID' && Math.abs(line.offset)+MARKING_WIDTH/2>=a.width-1e-5) continue
      const shift = line.kind==='WHITE_SOLID' ? undefined : taper
      const target = fiveToThree ? [5,3,-1,1,-1,0][line.laneIndex ?? -1] : undefined
      const other=pairs ? pairs.get(line) : to.find(r=>r.kind===line.kind && (fiveToThree ? r.laneIndex===target :
        Math.abs(r.offset-line.offset-(shift?.shift ?? 0))<.001))
      if (!other) continue
      const point=(s:number,d:number)=>{
        const t=s/length, u=1-t
        d+=(other.offset-line.offset)*t*t*(3-2*t)
        if (bend) {
          const row=bend.sample(t)
          const x=row.x-d*Math.sin(row.heading),y=row.y+d*Math.cos(row.heading)
          const z=height(x,y)
          return z===undefined ? null : [x,z+.035,y]
        }
        if (drawn?.spine) {
          const row=cutAt(drawn.spine,s)
          const x=row.x+d*row.nx,y=row.y+d*row.ny
          const z=height(x,y)
          return z===undefined ? null : [x,z+.035,y]
        }
        const x=p.x*u+q.x*t+d*(p.nx*sa*u+q.nx*sb*t)
        const y=p.y*u+q.y*t+d*(p.ny*sa*u+q.ny*sb*t)
        const z=height(x,y)
        return z===undefined ? null : [x,z+.035,y]
      }
      const paint=(start:number,end:number,style:LaneMarkingType)=>{
        if (style==='NONE') return
        const out = !crossing && style.includes('YELLOW') ? yellow : white
        const dash = crossing ? 1.2 : style.startsWith('DASHED') ? DASH_LENGTH : length
        const period = crossing ? 2.4 : style.startsWith('DASHED') ? DASH_LENGTH + DASH_GAP : length
        const step = fork ? length : bend ? .3 : 1
        const offsets = !crossing && style.includes('DOUBLE') ? [-.16,.16] : [0]
        for (let s=0;s<end;s+=period) {
          const stop=Math.min(end,s+dash)
          for (const extra of offsets) for (let k=Math.max(start,s);k<stop-1e-6;k+=step) {
            const d=line.offset+extra, half=MARKING_WIDTH/2
            const next=Math.min(stop,k+step)
            const a=point(k,d+half), b=point(k,d-half), c=point(next,d+half), e=point(next,d-half)
            if (a && b && c && e) out.push(...a,...c,...b,...b,...c,...e)
          }
        }
      }
      const joins=(arm:typeof a,sign:number)=>drawn?.branches.some(branch=>{
        if (drawn.connections.get(branch.id)?.host!==arm) return false
        const s=branch.section, h=arm.section
        return ((s.x-h.x)*h.nx+(s.y-h.y)*h.ny)*sign*line.offset>0
      })
      const atStart=line.kind==='WHITE_SOLID' && joins(a,sa)
      const atEnd=line.kind==='WHITE_SOLID' && joins(b,sb)
      if (drawn && !from.includes(line)) paint(length*.3,length,other.style)
      else if (drawn && !to.includes(other)) paint(0,length*.7,line.style)
      else if ((atStart || atEnd) && line.style==='SOLID_WHITE' && other.style==='SOLID_WHITE') {
        const lo=atStart ? length*.3 : 0, hi=atEnd ? length*.7 : length
        paint(0,lo,'SOLID_WHITE')
        paint(lo,hi,'DASHED_WHITE')
        paint(hi,length,'SOLID_WHITE')
      } else if (line.style===other.style) paint(0,length,line.style)
      else {
        paint(0,length/2,line.style)
        paint(length/2,length,other.style)
      }
    }
  }
  const geometry=(values:number[])=>values.length
    ? new THREE.BufferGeometry().setAttribute('position',new THREE.Float32BufferAttribute(values,3))
    : undefined
  return {white:geometry(white),yellow:geometry(yellow)}
}

import type { Point2D, RoadSegment } from '@/types/road-network'
import { buildCubicCenterLine } from '@/adapters/BezierJsAdapter'
import { distance, polylineLength } from './polylineGeometry'
import { polylineSelfIntersects } from './drawingInteractionService'

export type ConnectionMode = 'loop' | 'connect' | 'curve'
type P = Point2D
const tau = 2 * Math.PI
const sub = (a:P,b:P) => ({x:a.x-b.x,y:a.y-b.y})
const offset = (p:P,d:P,t:number) => ({x:p.x+d.x*t,y:p.y+d.y*t})
const normal = (p:P) => ({x:-p.y,y:p.x})
const cross = (a:P,b:P) => a.x*b.y-a.y*b.x
const dot = (a:P,b:P) => a.x*b.x+a.y*b.y
const angle = (d:P) => Math.atan2(d.y,d.x)

export function circleArc(center:P,radius:number,start:number,sweep:number):P[] {
  const count = Math.max(2,Math.ceil(Math.abs(sweep)/.04))
  return Array.from({length:count+1},(_,i)=>{
    const theta = start+sweep*i/count
    return {x:center.x+radius*Math.cos(theta),y:center.y+radius*Math.sin(theta)}
  })
}

function arc(c:P,a:P,b:P,sign:number) {
  if (distance(a,b)<1e-6) return [a]
  const start=angle(sub(a,c)), end=angle(sub(b,c))
  const sweep=sign*((sign*(end-start)+tau)%tau)
  return [a,...circleArc(c,distance(a,c),start,sweep).slice(1,-1),b]
}

/** 沿线段向外的单位切向，跳过重复的端点采样。 */
export function outward(seg:RoadSegment,id:string) {
  const line=seg.startNodeId===id ? seg.centerLine : [...seg.centerLine].reverse()
  const next=line.find(p=>distance(line[0],p)>1e-6)
  if (!next) throw new Error('无法识别路端方向')
  const d=sub(line[0],next), length=Math.hypot(d.x,d.y)
  return {x:d.x/length,y:d.y/length}
}

// u 为出发方向，v 为驶入下一段的方向。两条延长线在两个断头的后方相交时，
// 按 u → -v → -u → v 绕外侧。直角断头对应三个同向的四分之一圆。
export function outsideLoop(a:P,u:P,b:P,v:P,halfWidth:number,size?:number) {
  const det=cross(u,v)
  if (Math.abs(det)<1e-7) return
  const delta=sub(b,a)
  const first=-cross(delta,v)/det, last=-cross(u,delta)/det
  if (first<=0 || last<=0) return
  const sign=-Math.sign(det)
  const turn=Math.atan2(Math.abs(det),dot(u,v))
  const factor=Math.tan(turn/2)
  const min=halfWidth+.2
  const radius=size ?? Math.max(min,Math.min(distance(a,b)*.4,Math.max(first,last)/factor))
  // 半径较大时沿原路延伸，多出的长度移到外弧之前和之后，避免折回。
  const reach=radius*factor
  const p=offset(a,u,Math.max(0,reach-first))
  const q=offset(b,v,-Math.max(0,reach-last))
  const c=offset(p,normal(u),sign*radius)
  const d=offset(q,normal(v),sign*radius)
  const center=offset(c,v,-Math.max(0,last-reach))
  // 把手落在第一弯，沿出发方向的位移随半径单调增加，斜交时也能往返拖动。
  const angle=Math.min(Math.PI/2,(Math.PI-turn)*2/3)
  const forward=Math.sin(angle)
  const handle=offset(offset(c,u,radius*forward),normal(u),-sign*radius*Math.cos(angle))

  function radiusAt(point:P) {
    const projection=dot(sub(point,a),u)
    const r=projection/forward
    return r*factor<=first ? r : (projection+first)/(forward+factor)
  }
  function line() {
    const s=sign*radius
    const points=[a,
      ...arc(c,p,offset(c,normal(v),s),sign),
      ...arc(center,offset(center,normal(v),s),offset(center,normal(u),s),sign),
      ...arc(d,offset(d,normal(u),s),q,sign),b]
    // 共圆或直段收缩为零时只留一个切点。
    return points.filter((point,i)=>!i || distance(point,points[i-1])>1e-7)
  }
  return {radius,min,center:c,handle,radiusAt,line}
}

// 其余接法用一条圆弧和两侧直线。圆心必须同时落在两条切线的等距偏移线上。
function loops(a:P,u:P,b:P,v:P,r:number,extension:number) {
  const det=cross(u,v), delta=sub(b,a)
  if (Math.abs(det)<1e-7) {
    if (dot(u,v)>0) return []
    const lateral=cross(u,delta), along=dot(u,delta)
    const p=offset(a,u,extension+Math.max(0,along))
    const q=offset(b,v,-extension+Math.min(0,along))
    return [[a,...arc(offset(p,normal(u),lateral/2),p,q,Math.sign(lateral)),b]]
  }
  const paths:P[][]=[]
  for (const sign of [-1,1]) {
    const d=offset(delta,sub(normal(v),normal(u)),sign*r)
    const first=cross(d,v)/det, last=cross(u,d)/det
    if (first<.1 || last<.1) continue
    const p=offset(a,u,first), q=offset(b,v,-last)
    paths.push([a,...arc(offset(p,normal(u),sign*r),p,q,sign),b])
  }
  return paths
}

// 枚举两端左右转组合。两圆心连线在公切线法向上的投影等于有符号半径差。
function connections(a:P,u:P,b:P,v:P,r:number) {
  const paths:P[][]=[]
  for (const i of [-1,1]) for (const j of [-1,1]) {
    const c=offset(a,normal(u),i*r), d=offset(b,normal(v),j*r)
    const gap=distance(c,d), lateral=(j-i)*r
    if (gap<=Math.abs(lateral)+1e-6) continue
    const theta=angle(sub(d,c))-Math.asin(lateral/gap)
    const n={x:-Math.sin(theta),y:Math.cos(theta)}
    const p=offset(c,n,-i*r), q=offset(d,n,-j*r)
    paths.push([...arc(c,a,p,i),...arc(d,q,b,j)])
  }
  return paths
}

export function connectionPaths(mode:ConnectionMode,a:P,u:P,b:P,v:P,halfWidth:number,size?:number) {
  const gap=distance(a,b)
  if (gap<1e-5) throw new Error('请选择两个不同位置的路端')
  const parallel=mode==='loop' && Math.abs(cross(u,v))<1e-7
  if (parallel && dot(u,v)>0) throw new Error('回路需要相向折返或相交的切线，可改用创建连接')
  const outside=mode==='loop' && outsideLoop(a,u,b,v,halfWidth,size)
  const radius=parallel ? Math.abs(cross(u,sub(b,a)))/2 : outside ? outside.radius : size ?? Math.max(halfWidth+1,gap*.25)
  if (mode!=='curve' && radius<=halfWidth+.1) throw new Error('半径小于路幅所需空间，请加大半径或路端间距')
  const handle=size ?? gap*.4
  const paths=mode==='curve'
    ? [buildCubicCenterLine(a,offset(a,u,handle),offset(b,v,-handle),b,64)]
    : outside ? [outside.line()]
    : mode==='loop' ? loops(a,u,b,v,radius,size ?? Math.max(5,gap*.25))
    : connections(a,u,b,v,radius)
  return paths.filter(line=>fitsRoadWidth(line,halfWidth)).sort((a,b)=>polylineLength(a)-polylineLength(b))
}

export function fitsRoadWidth(line:P[],halfWidth:number) {
  return !polylineSelfIntersects(line) && line.every((p,i)=>{
    if (!i || i===line.length-1) return true
    const prev=line[i-1], next=line[i+1]
    const x=sub(p,prev), y=sub(next,p)
    return dot(x,y)>0 && 2*halfWidth*Math.abs(cross(x,y)) <
      distance(prev,p)*distance(p,next)*distance(prev,next)
  })
}

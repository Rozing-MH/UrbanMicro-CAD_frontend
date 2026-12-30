import type { Point2D, RoadNetwork, RoadNode, RoadSegment } from '@/types/road-network'
import { buildCubicCenterLine } from '@/adapters/BezierJsAdapter'
import { circleArc, outward, fitsRoadWidth } from '@/services/roadConnections'
import { distance, polylineLength } from '@/services/polylineGeometry'
import { MIN_SEGMENT_LENGTH, rampElevationMode } from '@/services/drawingInteractionService'
import { reshapeWarning } from '@/services/topologyHealingService'
import { junctionLayout, junctionSurface } from '@/services/junctionGeometry'
import { addSegment, captureRoadNetwork, finishTopology } from './roadDrawTopology'

type P=Point2D
const offset=(p:P,d:P,t:number)=>({x:p.x+d.x*t,y:p.y+d.y*t})
const dot=(p:P,q:P)=>p.x*q.x+p.y*q.y

/** 圆心在两端的中垂线上。平行断头前方留出转弯空间，相向直路保持居中。 */
export function ringFrame(a:RoadNode,b:RoadNode,from:RoadSegment,to:RoadSegment) {
  const half=distance(a.position,b.position)/2
  if (half<1e-5) throw new Error('请选择不同位置的路端')
  const axis={x:(b.position.x-a.position.x)/(2*half),y:(b.position.y-a.position.y)/(2*half)}
  const normal={x:-axis.y,y:axis.x}
  const u=outward(from,a.id), v=outward(to,b.id)
  const shift=.45*half*(dot(u,normal)+dot(v,normal))
  const center=offset(offset(a.position,axis,half),normal,shift)
  const min=from.profile.totalWidth/2+.2
  const max=half-MIN_SEGMENT_LENGTH
  const radius=Math.min(max,Math.max(min,half*.5))
  return {center,axis,normal,radius,min,max,u,v}
}

function approach(p:P,q:P,tangent:P,inward:P,halfWidth:number) {
  const span=distance(p,q)
  if (dot(tangent,inward)>1-1e-8 && Math.abs((q.x-p.x)*inward.y-(q.y-p.y)*inward.x)<1e-6) return [p,q]
  // 原路端沿原切向延伸，进环前转到径向，给两条环臂留出独立切口。
  for (const ratio of [.4,.32,.5,.24]) {
    const line=buildCubicCenterLine(p,offset(p,tangent,span*ratio),offset(q,inward,-span*ratio),q,48)
    if (fitsRoadWidth(line,halfWidth)) return line
  }
  throw new Error('接入弯道过急，请减小半径或拉开两端间距')
}

export function createRoadRing(base:RoadNetwork,a:RoadNode,b:RoadNode,from:RoadSegment,to:RoadSegment,
  genId:()=>string,size?:number) {
  const {profile}=from
  const frame=ringFrame(a,b,from,to)
  const {center,axis,u,v,min,max}=frame
  const radius=size ?? frame.radius
  if (max<min) throw new Error('路端间距过短，圆环两侧各需至少 5 m 接入空间')
  if (radius<min || radius>max) throw new Error('半径范围 '+min.toFixed(2)+' 至 '+max.toFixed(2)+' m，两端需留接入空间')
  const start=Math.atan2(-axis.y,-axis.x)
  const arcs=Array.from({length:4},(_,i)=>circleArc(center,radius,start-i*Math.PI/2,-Math.PI/2))
  const entry=approach(a.position,arcs[0][0],u,axis,profile.totalWidth/2)
  const exit=approach(b.position,arcs[2][0],v,{x:-axis.x,y:-axis.y},profile.totalWidth/2).reverse()
  const network=captureRoadNetwork(base)
  const preview:RoadSegment[]=[]
  const quarter=polylineLength(arcs[0]), lead=polylineLength(entry)
  const length=lead+2*quarter+polylineLength(exit)
  const mode=rampElevationMode('GROUND',a.elevation,b.elevation)
  const affected=new Set([a.id,b.id])
  const nodes=arcs.map((arc,i)=>{
    const t=(lead+Math.min(i,4-i)*quarter)/length
    const node:RoadNode={id:genId(),position:arc[0],elevation:a.elevation+(b.elevation-a.elevation)*t,
      controlMode:'NONE',connectedSegmentIds:[],polygonVertices:[]}
    network.nodes.set(node.id,node)
    affected.add(node.id)
    return node
  })
  function append(first:RoadNode,last:RoadNode,line:P[]) {
    const centerLine=[first.position,...line.slice(1,-1),last.position]
    const s:RoadSegment={id:genId(),startNodeId:first.id,endNodeId:last.id,centerLine,profile,
      length:polylineLength(centerLine),isCurved:line.length>2,elevation:{startZ:first.elevation,endZ:last.elevation,mode}}
    const warning=reshapeWarning(s,centerLine,network.segments)
    if (warning) throw new Error(warning)
    addSegment(network,s)
    preview.push(s)
  }
  arcs.forEach((arc,i)=>append(nodes[i],nodes[(i+1)%4],arc))
  append(a,nodes[0],entry)
  append(nodes[2],b,exit)
  finishTopology(base,network,affected,new Map(),[])
  for (const id of affected) {
    const n=network.nodes.get(id)!
    const layout=junctionLayout(n,network.segments)
    if (!layout || !junctionSurface(n,layout)) throw new Error('圆环接入口空间不足，请调整半径或路端')
  }
  return {network,preview,detail:'半径 '+radius.toFixed(1)+' m · '+(entry.length+exit.length===4?'直线接入':'相切接入')}
}

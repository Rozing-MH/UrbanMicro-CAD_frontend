import type { Point2D, RoadNetwork, RoadNode, RoadSegment } from '@/types/road-network'
import { circleArc } from '@/services/roadConnections'
import { distance, polylineLength } from '@/services/polylineGeometry'
import { reshapeWarning } from '@/services/topologyHealingService'
import { junctionLayout } from '@/services/junctionGeometry'
import { rampElevationMode } from '@/services/drawingInteractionService'
import { reshapeSegment } from './adjustNodeCommand'
import { captureRoadNetwork, finishTopology } from './roadDrawTopology'

export type ArrangeMode='line'|'circle'|'slope'

function ring(nodes:RoadNode[],size?:number) {
  const n=nodes.length
  const center=nodes.reduce((c,{position:p})=>({x:c.x+p.x/n,y:c.y+p.y/n}),{x:0,y:0})
  const radius=size ?? nodes.reduce((r,p)=>r+distance(center,p.position)/n,0)
  const first=nodes[0].position
  const start=Math.atan2(first.y-center.y,first.x-center.x)
  const area=nodes.reduce((sum,{position:p},i)=>{
    const q=nodes[(i+1)%n].position
    return sum+(p.x-center.x)*(q.y-center.y)-(p.y-center.y)*(q.x-center.x)
  },0)
  const step=(area<0?-1:1)*2*Math.PI/n
  return {radius,arc:(i:number)=>circleArc(center,radius,start+i*step,step)}
}

export function arrangeRoadNodes(base:RoadNetwork,mode:ArrangeMode,nodes:RoadNode[],size?:number) {
  const network=captureRoadNetwork(base)
  const count=nodes.length
  const first=nodes[0], last=nodes[count-1]
  const circle=mode==='circle'?ring(nodes,size):undefined
  const paths=new Map<string,Point2D[]>()
  const lengths=[0]
  for (let i=0;i<(circle?count:count-1);i++) {
    const a=nodes[i], b=nodes[(i+1)%count]
    const common=a.connectedSegmentIds.filter(id=>b.connectedSegmentIds.includes(id))
    if (common.length>1 || (mode==='slope' && !common.length)) throw new Error('请沿连续道路逐个选择相邻节点')
    if (!common.length) continue
    const s=base.segments.get(common[0])!
    if (circle && circle.radius<=s.profile.totalWidth/2+.1) throw new Error('圆环半径不足以容纳路幅')
    const path=circle ? circle.arc(i) : [a.position,b.position]
    paths.set(s.id,s.startNodeId===a.id?path:path.reverse())
    lengths.push(lengths.at(-1)!+polylineLength(s.centerLine))
  }
  const length=lengths.at(-1)!
  const dz=last.elevation-first.elevation
  const changed=new Set<string>()
  nodes.forEach((node,i)=>{
    if (!circle && (i===0 || i===count-1)) return
    const t=i/(count-1)
    const position=circle ? circle.arc(i)[0] : mode==='line' ? {
      x:first.position.x+(last.position.x-first.position.x)*t,
      y:first.position.y+(last.position.y-first.position.y)*t,
    } : node.position
    const elevation=mode==='slope'?first.elevation+dz*lengths[i]/length:node.elevation
    network.nodes.set(node.id,{...node,position,elevation})
    for (const id of node.connectedSegmentIds) changed.add(id)
  })
  const affected=new Set<string>()
  const preview:RoadSegment[]=[]
  for (const id of changed) {
    const s=base.segments.get(id)!
    const a=network.nodes.get(s.startNodeId)!, b=network.nodes.get(s.endNodeId)!
    let next:RoadSegment
    if (mode==='slope') {
      const startZ=a.elevation,endZ=b.elevation
      next={...s,meshData:undefined,elevation:{startZ,endZ,mode:rampElevationMode(s.elevation.mode,startZ,endZ)}}
    } else if (paths.has(id)) {
      const centerLine=[a.position,...paths.get(id)!.slice(1,-1),b.position]
      next={...s,centerLine,length:polylineLength(centerLine),isCurved:!!circle,controlPoint:undefined,meshData:undefined}
    } else next=reshapeSegment(s,a,b,true)
    network.segments.set(id,next)
    preview.push(next)
    affected.add(a.id)
    affected.add(b.id)
  }
  // 全部端点就位后再校验，避免中间状态产生假交叉。
  for (const s of preview) {
    const warning=reshapeWarning(s,s.centerLine,network.segments,base.segments.get(s.id))
    if (warning) throw new Error(warning)
  }
  finishTopology(base,network,affected,new Map(),[])
  for (const id of affected) {
    if (junctionLayout(base.nodes.get(id)!,base.segments) && !junctionLayout(network.nodes.get(id)!,network.segments)) {
      throw new Error('路口切口相交，请调整节点或半径')
    }
  }
  const detail=circle ? '半径 '+circle.radius.toFixed(1)+' m' : mode==='slope'
    ? '坡度 '+(dz*100/length).toFixed(2)+'%' : '间距 '+(distance(first.position,last.position)/(count-1)).toFixed(1)+' m'
  return {network,preview,detail}
}

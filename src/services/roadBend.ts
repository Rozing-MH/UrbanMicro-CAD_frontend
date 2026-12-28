import type { Point2D, RoadSegment } from '@/types/road-network'
import { buildQuadraticCenterLine } from '@/adapters/BezierJsAdapter'
import { roadSections, cutAt } from './roadElevation'

export function bendHandle(seg:RoadSegment): Point2D {
  if (seg.controlPoint) return seg.controlPoint
  const rows = roadSections(seg.centerLine,seg.elevation)
  const {x,y} = cutAt(rows,rows.at(-1)!.arc/2)
  return {x,y}
}

export function bendRoad(seg:RoadSegment, point:Point2D) {
  const line = seg.centerLine
  if (seg.controlPoint || line.length===2) {
    return {controlPoint:point, centerLine:buildQuadraticCenterLine(line[0],point,line.at(-1)!)}
  }
  // 切分和自由手绘只保留采样线。按原里程向两端衰减位移，保留局部弯折。
  const rows = roadSections(line,seg.elevation)
  const length = rows.at(-1)!.arc
  const mid = cutAt(rows,length/2)
  const samples=[...rows]
  // 稀疏手绘线也需要足够的断面，避免只移动一个点而形成尖角。
  for (let i=1;i<32;i++) {
    const arc=length*i/32
    if (i!==16 && rows.length>=33) continue
    if (!rows.some(p=>Math.abs(p.arc-arc)<1e-5)) samples.push(cutAt(rows,arc))
  }
  return {controlPoint:undefined,centerLine:samples.sort((a,b)=>a.arc-b.arc).map(p=>{
    const t = p.arc/length, weight = 4*t*(1-t)
    return {x:p.x+(point.x-mid.x)*weight,y:p.y+(point.y-mid.y)*weight}
  })}
}

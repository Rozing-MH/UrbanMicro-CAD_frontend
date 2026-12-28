import { describe, expect, it } from 'vitest'
import { mainRoadProfile, rampProfile } from '@/utils/roadProfiles'
import { clippedSections, junctionLayout, junctionSurface, travelSections } from '@/services/junctionGeometry'
import { cutAt } from '@/services/roadElevation'
import { polylineLength } from '@/services/polylineGeometry'
import type { RoadNode, RoadSegment, Point2D } from '@/types/road-network'

function fixture(count:2|4|6, through:boolean, side:number, reverse:boolean) {
  const c = Math.cos(.42), s = Math.sin(.42)
  const point = (x:number,y:number)=>({x:30+c*x-s*y,y:10+s*x+c*y})
  const lateral = (p:Point2D)=>(p.y-10)*c-(p.x-30)*s
  const origin = point(0,0)
  const node:RoadNode={id:'n',position:origin,connectedSegmentIds:[],controlMode:'NONE',elevation:6,polygonVertices:[]}
  const roads = new Map<string,RoadSegment>()
  function add(id:string,profile:RoadSegment['profile'],line:Point2D[],endZ:number) {
    const centerLine = reverse ? line.reverse() : line
    const road:RoadSegment={id,profile,startNodeId:reverse?id:'n',endNodeId:reverse?'n':id,
      isCurved:line.length>2,length:polylineLength(line),centerLine,
      elevation:{startZ:reverse?endZ:6,endZ:reverse?6:endZ,mode:'BRIDGE'}}
    roads.set(id,road)
    node.connectedSegmentIds.push(id)
    return road
  }
  const main = add('main',mainRoadProfile(count),[origin,point(120,0)],6)
  if (through) add('back',mainRoadProfile(count),[origin,point(-100,0)],6)
  else add('other',rampProfile(1),[origin,point(8,-22*side),point(22,-32*side)],6)
  const ramp = add('ramp',rampProfile(through?2:1),[origin,point(120,30*side)],0)
  return {node,roads,ramp,main,lateral}
}

describe('U30 手绘匝道',()=>{
  for (const count of [2,4,6] as const) for (const through of [false,true]) for (const reverse of [false,true]) {
    it(count+' 车道 '+(through?'单侧接贯通主路':'端头双匝道')+(reverse?' 逆向':' 正向'),()=>{
      const side = reverse?-1:1
      const {node,roads,ramp,main,lateral}=fixture(count,through,side,reverse)
      const original = structuredClone(ramp.centerLine)
      const layout = junctionLayout(node,roads)!
      expect(layout.drawnRamp).toBeDefined()
      const mesh = junctionSurface({...node,polygonVertices:layout.vertices},layout)!
      const p=mesh.positions
      for (let i=0;i<mesh.indices.length;i+=3) {
        const a=mesh.indices[i]*3,b=mesh.indices[i+1]*3,c=mesh.indices[i+2]*3
        const up=(p[b+2]-p[a+2])*(p[c]-p[a])-(p[b]-p[a])*(p[c+2]-p[a+2])
        expect(up).toBeGreaterThan(0)
      }
      const cuts = new Map([[node.id,layout]])
      const travel = travelSections(ramp,cuts)
      const rows = clippedSections(ramp,cuts)!
      const port = layout.arms.find(a=>a.id===ramp.id)!.section
      const head = reverse ? rows.at(-1)! : rows[0]
      expect(head.z).toBe(6)
      expect(head.nx).toBeCloseTo(layout.drawnRamp!.trunk.section.nx,6)
      expect(cutAt(travel,port.arc).x).toBeCloseTo(head.x,6)
      const clearance = rows.map(r=>side*lateral(r)-ramp.profile.totalWidth/2-main.profile.totalWidth/2)
      expect(Math.min(...clearance)).toBeGreaterThan(1)
      expect(rows.every((r,i)=>!i || r.arc>rows[i-1].arc)).toBe(true)
      expect(ramp.centerLine).toEqual(original)
    })
  }
})

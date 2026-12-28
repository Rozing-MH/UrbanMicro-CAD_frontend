import { describe, expect, it } from 'vitest'
import { mainRoadProfile, rampProfile } from '@/utils/roadProfiles'
import { checkRampFit, clippedSections, junctionLayout, junctionSurface, travelSections } from '@/services/junctionGeometry'
import { cutAt } from '@/services/roadElevation'
import { distance, polylineLength, projectOnPolyline } from '@/services/polylineGeometry'
import { buildQuadraticCenterLine } from '@/adapters/BezierJsAdapter'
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
  return {node,roads,ramp,main,lateral,add,point,origin}
}

describe('U33 变宽与双向分口',()=>{
  for (const mixed of [false,true]) for (const widened of [false,true]) for (const reverse of [false,true]) {
    it(`主路变宽 ${widened}，双向 ${mixed}，反画 ${reverse}`,()=>{
      const {node,roads,add,point,origin}=fixture(6,true,1,reverse)
      roads.clear()
      node.connectedSegmentIds=[]
      const east=add('east',mainRoadProfile(6),buildQuadraticCenterLine(origin,point(60,0),point(120,13)),10)
      const west=add('west',mainRoadProfile(widened?4:6),buildQuadraticCenterLine(origin,point(-60,0),point(-120,8)),4)
      const links=[
        [add('out',rampProfile(1),[origin,point(95,48)],6),east],
        [add('in',rampProfile(2),[origin,point(mixed?-100:100,-52)],7),mixed?west:east],
      ]
      if (mixed) {
        links.push([add('north',rampProfile(1),[origin,point(-105,52)],3),west])
        links.push([add('south',rampProfile(1),[origin,point(90,74)],9),east])
      }
      const layout=junctionLayout(node,roads)!
      expect(layout?.drawnRamp).toBeDefined()
      checkRampFit(node,roads,layout)
      const mesh=junctionSurface({...node,polygonVertices:layout.vertices},layout)!
      expect(mesh.indices.length).toBe((mesh.positions.length/3-3)*3)
      const cuts=new Map([[node.id,layout]])
      for (const arm of layout.arms) {
        const s=arm.section
        for (const sign of [-1,1]) {
          const x=Math.fround(s.x+sign*arm.width*s.nx),y=Math.fround(s.y+sign*arm.width*s.ny)
          expect(mesh.indices.some(i=>mesh.positions[3*i]===x && mesh.positions[3*i+2]===y &&
            mesh.positions[3*i+1]===Math.fround(s.z))).toBe(true)
        }
      }
      for (const [branch,host] of links) {
        const rows=clippedSections(branch,cuts)!
        const main=clippedSections(host,cuts)!
        const [port,next]=reverse ? rows.slice(-2).reverse() : rows
        const head=main.at(reverse?-1:0)!
        expect(port.z).toBeCloseTo(head.z,6)
        expect(port.nx).toBeCloseTo(head.nx,6)
        expect(port.ny).toBeCloseTo(head.ny,6)
        const slope=(host.elevation[reverse?'startZ':'endZ']-node.elevation)/host.length
        expect((next.z-port.z)/Math.abs(next.arc-port.arc)).toBeCloseTo(slope,2)
        expect(Math.min(...rows.map(s=>distance(s,projectOnPolyline(s,main)!))))
          .toBeGreaterThan((host.profile.totalWidth+branch.profile.totalWidth)/2)
      }
    })
  }
})

describe('U31 弯坡主路同侧分口',()=>{
  for (const side of [1,-1]) for (const reverse of [true,false]) for (const through of [true,false]) {
    it(`方向 ${side}，反画 ${reverse}，贯通 ${through}`,()=>{
      const {node,roads,add,point,origin}=fixture(6,through,side,reverse)
      roads.clear()
      node.connectedSegmentIds=[]
      const main=add('front',mainRoadProfile(6),buildQuadraticCenterLine(origin,point(50,0),point(100,25*side)),10)
      if (through) add('back',mainRoadProfile(6),buildQuadraticCenterLine(origin,point(-50,0),point(-100,15*side)),2)
      const outer=add('outer',rampProfile(1),[origin,point(100,61*side)],4)
      const inner=add('inner',rampProfile(2),[origin,point(100,46*side)],6)
      const middle=add('middle',rampProfile(1),[origin,point(100,54*side)],9)
      const layout=junctionLayout(node,roads)!
      const ramp=layout.drawnRamp!
      checkRampFit(node,roads,layout)
      expect(ramp.branches.map(a=>a.id)).toEqual(['inner','middle','outer'])
      const mesh=junctionSurface({...node,polygonVertices:layout.vertices},layout)!
      const p=mesh.positions
      for (let i=0;i<mesh.indices.length;i+=3) {
        const a=mesh.indices[i]*3,b=mesh.indices[i+1]*3,c=mesh.indices[i+2]*3
        expect((p[b+2]-p[a+2])*(p[c]-p[a])-(p[b]-p[a])*(p[c+2]-p[a+2])).toBeGreaterThan(0)
      }
      const cuts=new Map([[node.id,layout]])
      let previous=main
      for (const branch of [inner,middle,outer]) {
        const rows=clippedSections(branch,cuts)!
        const inside=clippedSections(previous,cuts)!
        const [port,next]=reverse ? rows.slice(-2).reverse() : rows
        expect(port.z).toBeCloseTo(ramp.trunk.section.z,6)
        expect(port.nx).toBeCloseTo(ramp.trunk.section.nx,6)
        expect((next.z-port.z)/Math.abs(next.arc-port.arc)).toBeCloseTo(4/main.length,2)
        const gap=Math.min(...rows.map(r=>distance(r,projectOnPolyline(r,inside)!)))-
          (branch.profile.totalWidth+previous.profile.totalWidth)/2
        expect(gap,branch.id).toBeGreaterThan(.4)
        previous=branch
      }
    })
  }
})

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

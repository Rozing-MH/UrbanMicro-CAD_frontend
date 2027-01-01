import { describe, expect, it } from 'vitest'
import { BufferAttribute, BufferGeometry } from 'three'
import { junctionDividers, junctionHeight } from '@/utils/junctionMarkings'
import { mainRoadProfile, rampProfile } from '@/utils/roadProfiles'
import { createLanesForSegment } from '@/utils/roadGeometry'
import { buildLaneMovements } from '@/services/laneMovements'
import { checkRampFit, clippedSections, junctionHandles, junctionLayout, junctionSurface, rebaseJunction, travelSections } from '@/services/junctionGeometry'
import { cutAt, roadSections } from '@/services/roadElevation'
import { drawnRampLayout } from '@/services/drawnRamp'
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
  function add(id:string,profile:RoadSegment['profile'],line:Point2D[],endZ:number,backwards=reverse) {
    const centerLine = backwards ? line.reverse() : line
    const road:RoadSegment={id,profile,startNodeId:backwards?id:'n',endNodeId:backwards?'n':id,
      isCurved:line.length>2,length:polylineLength(line),centerLine,
      elevation:{startZ:backwards?endZ:6,endZ:backwards?6:endZ,mode:'BRIDGE'}}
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

describe('U68 分道线接到导流鼻',()=>{
  for (const [wide,narrow,lanes,parallel] of [[4,2,1,false],[6,4,1,false],[6,2,2,false],[6,2,1,true]] as const) {
    for (const reverse of [false,true]) it(`${wide} 接 ${narrow}，匝道 ${lanes} 道，并排 ${parallel}，反画 ${reverse}`,()=>{
      const sign=reverse?-1:1
      const {node,roads,ramp,point,origin,add,lateral}=fixture(narrow,true,sign,reverse)
      roads.get('back')!.profile=mainRoadProfile(wide)
      ramp.profile=rampProfile(lanes)
      add('merge',rampProfile(lanes),[origin,point(120,-30*sign)],0,!reverse)
      if (parallel) {
        add('outer-out',rampProfile(1),[origin,point(120,55*sign)],0)
        add('outer-in',rampProfile(1),[origin,point(120,-55*sign)],0,!reverse)
      }
      const layout=junctionLayout(node,roads)!
      node.polygonVertices=layout.vertices
      const mesh=junctionSurface(node,layout)!
      const surface=new BufferGeometry()
      surface.setAttribute('position',new BufferAttribute(mesh.positions,3))
      surface.setIndex(new BufferAttribute(mesh.indices,1))
      const {white,yellow}=junctionDividers(layout,surface,roads,()=>undefined)
      const attr=white!.getAttribute('position')
      const offsets=Array.from({length:attr.count},(_,i)=>lateral({x:attr.getX(i),y:attr.getZ(i)}))
      const edge=narrow*3.5/2+1
      for (const side of [1,-1]) {
        const marks=offsets.map(d=>d*side)
        // 白线只能出现在分道线和导流区。原外缘向内收时会切过匝道正中。
        expect(marks.some(d=>Math.abs(d-edge)<.16)).toBe(true)
        expect(marks.some(d=>Math.abs(d-edge-2.3)<.16)).toBe(true)
        expect(marks.some(d=>d>edge+2.5 && d<edge+3.3)).toBe(false)
        if (lanes===2) expect(marks.some(d=>d>edge+3.4)).toBe(true)
        if (parallel) expect(marks.some(d=>d>edge+6)).toBe(true)
      }
      white!.dispose()
      yellow!.dispose()
      surface.dispose()
    })
  }
})

describe('U66 外道在变宽处分合流',()=>{
  for(const reverse of [false,true]) for(const adjacent of [false,true]){
    it((reverse?'汇入':'分出')+(adjacent?'靠行车侧':'隔着中央分隔带'),()=>{
      const side=(reverse?-1:1)*(adjacent?1:-1)
      const {node,roads,ramp}=fixture(2,true,side,reverse)
      roads.get('back')!.profile=mainRoadProfile(4)
      ramp.profile=rampProfile(1)
      const lanes=new Map([...roads.values()].flatMap(createLanesForSegment).map(l=>[l.id,l]))
      const network={nodes:new Map([[node.id,node]]),segments:roads,lanes,laneArrows:new Map()}
      const links=buildLaneMovements(network,new Map(),new Map(),{
        autoConnect:true,trafficLights:new Set(),
      }).inferred.get(node.id)!
      const pairs=links.map(link=>reverse?[link.toLaneId,link.fromLaneId]:[link.fromLaneId,link.toLaneId])
      const fromBack=pairs.filter(([id])=>id.startsWith('back:')).sort()
      expect(fromBack).toEqual([
        ['back:lane:2','main:lane:0'],
        ['back:lane:3',adjacent?'ramp:lane:0':'main:lane:0'],
      ])
    })
  }
})

describe('U62 端头向前分合流',()=>{
  for (const reverse of [false,true]) for (const count of [2,4,6] as const) {
    it(count+' 车道斜坡，单、双道混接，反画 '+reverse,()=>{
      const {node,roads,add,point,origin,main}=fixture(count,false,1,reverse)
      roads.clear()
      node.connectedSegmentIds=[]
      add(main.id,main.profile,[origin,point(-100,0)],10)
      const offsets=count===2 ? [13,-13] : count===4 ? [18,-18,6,-6] : [24,-12,12,0,-24]
      const lanes=offsets.map(y=>add(String(y),rampProfile(y===0?2:1),[origin,point(95,y)],2))
      const layout=junctionLayout(node,roads)!
      expect(layout.drawnRamp?.forward).toBe(true)
      expect(layout.drawnRamp!.branches.map(b=>Number(b.id))).toEqual(offsets.slice().sort((a,b)=>a-b))
      node.polygonVertices=layout.vertices
      checkRampFit(node,roads,layout)
      const mesh=junctionSurface(node,layout)!
      const cuts=new Map([[node.id,layout]])
      for (const road of lanes) {
        const rows=clippedSections(road,cuts)!
        const s=rows.at(reverse?-1:0)!
        const port=layout.arms.find(a=>a.id===road.id)!
        expect(s.z).toBe(6)
        expect(distance(s,port.section)).toBeLessThan(1e-6)
        expect(distance(rows.at(reverse?0:-1)!,road.centerLine.at(reverse?0:-1)!)).toBeLessThan(1e-6)
        for (const side of [-1,1]) {
          const p={x:s.x+side*s.nx*port.width,y:s.y+side*s.ny*port.width}
          expect(layout.vertices.some(v=>distance(p,v)<1e-5)).toBe(true)
        }
      }
      const surface=new BufferGeometry()
      surface.setAttribute('position',new BufferAttribute(mesh.positions,3))
      surface.setIndex(new BufferAttribute(mesh.indices,1))
      const height=junctionHeight(surface)
      const {white,yellow}=junctionDividers(layout,surface,roads,()=>undefined)
      for (const paint of [white!,yellow!]) {
        const points=paint.getAttribute('position')
        expect(points.count).toBeGreaterThan(36)
        let error=0
        for (let i=0;i<points.count;i++) {
          const z=height(points.getX(i),points.getZ(i))!
          error=Math.max(error,Math.abs(points.getY(i)-z-.035))
        }
        expect(error).toBeLessThan(1e-4)
        paint.dispose()
      }
      surface.dispose()
    })
  }

  it('从旧工程的普通 Y 口继续接第三、第四支，保留原快照与外侧手调',()=>{
    const {node,roads,add,point,origin}=fixture(4,false,1,false)
    node.connectedSegmentIds=['main']
    const one=add('one',rampProfile(1),[origin,point(-90,18)],6)
    const two=add('two',rampProfile(1),[origin,point(-90,6)],6)
    const oldRoads=new Map(roads)
    for (const r of [one,two]) oldRoads.set(r.id,{...r,profile:{...r.profile,id:'legacy',ramp:undefined}})
    const old=junctionLayout(node,oldRoads)!
    node.polygonVertices=structuredClone(old.vertices)
    node.polygonVertices[2].y+=.15
    const saved=structuredClone(node)
    let before=saved
    for (const y of [-6,-18]) {
      const previous=new Map(roads)
      node.connectedSegmentIds=before.connectedSegmentIds.slice()
      add(String(y),rampProfile(1),[origin,point(-90,y)],6)
      const next=rebaseJunction(before,node,previous,roads)
      const layout=junctionLayout(next,roads)!
      checkRampFit(next,roads,layout)
      const k=layout.arms.findIndex(a=>a.id==='main')*3+2
      expect(next.polygonVertices[k].y-layout.vertices[k].y).toBeCloseTo(.15)
      before=next
    }
    expect(saved.polygonVertices[2].y-old.vertices[2].y).toBeCloseTo(.15)
    expect(saved.connectedSegmentIds).toHaveLength(3)
  })

  it('端点重叠时仍拒绝新匝道',()=>{
    const {node,roads,add,point,origin}=fixture(4,false,1,false)
    node.connectedSegmentIds=['main']
    add('a',rampProfile(1),[origin,point(-90,6)],6)
    add('b',rampProfile(1),[origin,point(-90,8)],6)
    expect(()=>checkRampFit(node,roads)).toThrow(/间距不足|切口重叠|转弯过急/)
  })
})

describe('U47 收窄分口',()=>{
  for (const reverse of [true,false]) it('旧 1.8 m 分口重开贴近路缘且保留手调，反画 '+reverse,()=>{
    const {node,roads,ramp,main}=fixture(6,true,1,reverse)
    const paths=[...roads.values()].map(s=>{
      const end=s.centerLine[reverse?0:1]
      return {id:s.id,start:!reverse,sections:roadSections(s.centerLine,s.elevation),length:s.length,
        heading:Math.atan2(end.y-node.position.y,end.x-node.position.x),width:s.profile.totalWidth/2}
    })
    const old=drawnRampLayout(node,roads,paths,'u46')!
    const gap=(layout:typeof old)=>{
      const port=layout.drawnRamp!.connections.get(ramp.id)!
      return distance(port.branch.section,port.host.section)-(main.profile.totalWidth+ramp.profile.totalWidth)/2
    }
    expect(gap(old)).toBeCloseTo(1.8)
    node.polygonVertices=structuredClone(old.vertices)
    node.polygonVertices[5].x+=.2
    const saved=structuredClone(node)
    const layout=junctionLayout(node,roads)!
    expect(gap(layout)).toBeCloseTo(.3)
    expect(layout.adaptedNode!.polygonVertices[5].x).toBeCloseTo(layout.vertices[5].x+.2)
    expect(junctionSurface(node,layout)).not.toBeNull()
    expect(node).toEqual(saved)
  })
})

describe('U46 匝道接合',()=>{
  for (const sign of [-1,1]) it('双车道直角弯内外缘共用圆心，方向 '+sign,()=>{
    const {node,roads,main,ramp,origin,point}=fixture(6,true,sign,false)
    roads.delete('back')
    node.connectedSegmentIds=['main','ramp']
    main.profile=rampProfile(2)
    ramp.centerLine=[origin,point(0,sign*120)]
    ramp.length=120
    const layout=junctionLayout(node,roads)!
    const mesh=junctionSurface({...node,polygonVertices:layout.vertices},layout)!
    const center=point(6.5,sign*6.5)
    const radii=[3,10].map(r=>{
      let count=0
      for(let i=3;i<mesh.positions.length;i+=3) {
        const d=distance(center,{x:mesh.positions[i],y:mesh.positions[i+2]})
        if (Math.abs(d-r)<1e-4) count++
      }
      return count
    })
    expect(Math.min(...radii)).toBeGreaterThan(35)
  })

  it('在直路上延长分流，旧切面手调可恢复且不改写节点',()=>{
    const {node,roads}=fixture(6,true,1,false)
    const paths=[...roads.values()].map(s=>({
      id:s.id,start:true,sections:roadSections(s.centerLine,s.elevation),length:s.length,
      heading:Math.atan2(s.centerLine[1].y-node.position.y,s.centerLine[1].x-node.position.x),
      width:s.profile.totalWidth/2,
    }))
    const old=drawnRampLayout(node,roads,paths,'previous')!
    node.polygonVertices=structuredClone(old.vertices)
    node.polygonVertices[5].y+=.3
    const snapshot=structuredClone(node)
    const layout=junctionLayout(node,roads)!
    expect(layout.drawnRamp!.spine!.at(-1)!.arc).toBeGreaterThan(old.drawnRamp!.spine!.at(-1)!.arc*1.4)
    expect(layout.adaptedNode!.polygonVertices[5].y).toBeCloseTo(layout.vertices[5].y+.3)
    expect(junctionSurface(node,layout)).not.toBeNull()
    expect(node).toEqual(snapshot)
  })
})

describe('U35 双臂匝道纵坡',()=>{
  it('沿平主路延长时不绕回分流，旧分口手柄仍按原切面恢复',()=>{
    const {node,roads,main,ramp,origin,point}=fixture(4,true,1,false)
    roads.delete('back')
    node.connectedSegmentIds=[main.id,ramp.id]
    ramp.centerLine=[origin,point(-110,36)]
    ramp.length=polylineLength(ramp.centerLine)
    const layout=junctionLayout(node,roads)!
    expect(layout.drawnRamp).toBeUndefined()
    const rows=clippedSections(ramp,new Map([[node.id,layout]]))!
    expect(rows[0].z).toBe(6)
    expect(Math.abs(rows[1].z-rows[0].z)/distance(rows[0],rows[1])).toBeLessThan(.002)
    expect(distance(rows[0],main.centerLine[1])).toBeGreaterThan(main.length)
    // 用上一版的分口算法构造旧工程切面，验证手调路口不会被新判断覆盖。
    const legacy=drawnRampLayout(node,roads,[main,ramp].map(s=>({
      id:s.id,start:true,sections:roadSections(s.centerLine,s.elevation),length:s.length,
      heading:Math.atan2(s.centerLine[1].y-origin.y,s.centerLine[1].x-origin.x),width:s.profile.totalWidth/2,
    })))!
    node.polygonVertices=legacy.vertices
    node.tangentHandles=junctionHandles(node)
    node.tangentHandles[2].length=.1
    const restored=junctionLayout(node,roads)!
    expect(restored.drawnRamp).toBeDefined()
    expect(restored.vertices).toEqual(legacy.vertices)
  })

  it('同向的不同坡度在节点共享纵坡，原高程不变',()=>{
    const {node,roads,main,ramp,origin,point}=fixture(2,true,1,false)
    roads.delete('back')
    node.connectedSegmentIds=[main.id,ramp.id]
    main.profile=rampProfile(1)
    main.elevation.endZ=9
    ramp.centerLine=[origin,point(-120,0)]
    ramp.length=120
    const layout=junctionLayout(node,roads)!
    const cuts=new Map([[node.id,layout]])
    for(const s of [main,ramp]) {
      const rows=travelSections(s,cuts)
      expect(rows[0].z).toBeCloseTo(node.elevation,8)
      expect((rows[1].z-rows[0].z)/rows[1].arc).toBeCloseTo(s===main ? 1/30 : -1/30,6)
    }
  })

  it.each([false,true])('平坡接下坡，双端变坡且路面、行驶断面共边，反画 %s',reverse=>{
    const {node,roads,main,add,origin,point}=fixture(2,true,1,reverse)
    roads.clear()
    node.connectedSegmentIds=[]
    add('high',rampProfile(1),[origin,point(-60,0)],6)
    const ramp=add('slope',rampProfile(1),[origin,point(120,0)],0)
    const far={...node,id:'slope',elevation:0,position:point(120,0),connectedSegmentIds:['slope','low']}
    roads.set('low',{...main,id:'low',profile:rampProfile(1),startNodeId:'slope',endNodeId:'tip',
      centerLine:[far.position,point(200,0)],length:80,elevation:{mode:'GROUND',startZ:0,endZ:0}})
    const cuts=new Map([node,far].map(n=>[n.id,junctionLayout(n,roads)!]))
    const rows=clippedSections(ramp,cuts)!
    const full=travelSections(ramp,cuts)
    if(reverse) { rows.reverse(); full.reverse() }
    expect(full[0].z).toBe(6)
    expect(full.at(-1)!.z).toBe(0)
    expect(rows[0].z).toBe(6)
    expect(rows.at(-1)!.z).toBe(0)
    const grades=rows.slice(1).map((p,i)=>(rows[i].z-p.z)/distance(rows[i],p))
    expect(grades[0]).toBeLessThan(.002)
    expect(grades.at(-1)).toBeLessThan(.002)
    expect(Math.min(...grades)).toBeGreaterThanOrEqual(0)
    expect(Math.max(...grades)).toBeLessThan(.08)
    for (const n of [node,far]) {
      const layout=cuts.get(n.id)!
      const mesh=junctionSurface({...n,polygonVertices:layout.vertices},layout)!
      expect(mesh.positions.filter((_,i)=>i%3===1).every(z=>z===n.elevation)).toBe(true)
    }
  })
})

describe('U34 短匝道、急弯与手调边界',()=>{
  for (const reverse of [false,true]) for (const [x,y,lanes] of [[4,21,1],[7,25,2],[9,20,1],[3,25,1],[0,25,1]] as const) {
    it(`短分口 (${x},${y})，反画 ${reverse}`,()=>{
      const side=reverse?-1:1
      const {node,roads,ramp,point,origin,main}=fixture(6,true,side,reverse)
      ramp.profile=rampProfile(lanes)
      const tip=point(x,y*side)
      ramp.centerLine=reverse?[tip,origin]:[origin,tip]
      ramp.length=polylineLength(ramp.centerLine)
      const layout=junctionLayout(node,roads)!
      expect(layout?.drawnRamp).toBeDefined()
      checkRampFit(node,roads,layout)
      const cuts=new Map([[node.id,layout]])
      const rows=clippedSections(ramp,cuts)!
      const trunk=clippedSections(main,cuts)!
      const [first,last]=reverse?[rows.at(-1)!,rows[0]]:[rows[0],rows.at(-1)!]
      expect(distance(last,tip)).toBeLessThan(1e-6)
      expect(first.z).toBe(6)
      expect(Math.abs(first.nx)).toBeCloseTo(Math.abs(trunk[0].nx))
      for (const [i,s] of rows.entries()) {
        expect(distance(s,projectOnPolyline(s,trunk)!)).toBeGreaterThan(13.5+lanes*1.75)
        if (!i) continue
        const p=rows[i-1]
        expect(distance(p,s)).toBeGreaterThan(1.75*lanes*Math.hypot(p.nx-s.nx,p.ny-s.ny))
      }
    })
  }

  it('双向两车道接约 11 m 的匝道，弯道两侧均不折返',()=>{
    const {node,roads,ramp,origin,point}=fixture(2,true,1,false)
    ramp.profile=rampProfile(1)
    ramp.centerLine=[origin,point(5,10)]
    ramp.length=polylineLength(ramp.centerLine)
    const layout=junctionLayout(node,roads)!
    expect(layout.drawnRamp).toBeDefined()
    checkRampFit(node,roads,layout)
    const rows=clippedSections(ramp,new Map([[node.id,layout]]))!
    for (const [i,s] of rows.entries()) {
      if (!i) continue
      const a=rows[i-1]
      for (const d of [-1.75,1.75]) {
        const dx=s.x-a.x+d*(s.nx-a.nx),dy=s.y-a.y+d*(s.ny-a.ny)
        expect(dx*a.ny-dy*a.nx).toBeGreaterThan(0)
        expect(dx*s.ny-dy*s.nx).toBeGreaterThan(0)
      }
    }
  })

  it('反画回头弯保持原端点、末端切线和整幅路面',()=>{
    const {node,roads,ramp,point,origin}=fixture(6,true,1,true)
    ramp.profile=rampProfile(1)
    ramp.centerLine=buildQuadraticCenterLine(origin,point(25,33),point(15,25)).reverse()
    ramp.length=polylineLength(ramp.centerLine)
    const layout=junctionLayout(node,roads)!
    expect(layout.drawnRamp).toBeDefined()
    checkRampFit(node,roads,layout)
    const [first,next]=clippedSections(ramp,new Map([[node.id,layout]]))!
    const [tip,adjacent]=ramp.centerLine
    expect(distance(first,tip)).toBeCloseTo(0)
    expect(first.nx).toBeCloseTo((tip.y-adjacent.y)/distance(tip,adjacent))
    expect((next.x-tip.x)*first.ny-(next.y-tip.y)*first.nx).toBeGreaterThan(0)
  })

  for (const x of [6,2]) it(`两端分别接六车道主路，纵向相距 ${x} m`,()=>{
    const {node,roads,ramp,origin,point}=fixture(6,true,1,false)
    const tip=point(x,38)
    ramp.profile=rampProfile(1)
    ramp.centerLine=[origin,tip]
    ramp.length=polylineLength(ramp.centerLine)
    const far={...node,id:ramp.endNodeId,position:tip,elevation:0,connectedSegmentIds:['east','west',ramp.id]}
    for (const [id,dx] of [['east',90],['west',-90]] as const) {
      roads.set(id,{...ramp,id,startNodeId:far.id,endNodeId:id,centerLine:[tip,point(x+dx,38)],
        length:90,profile:mainRoadProfile(6),elevation:{...ramp.elevation,startZ:0}})
    }
    const nodes=new Map([[node.id,node],[far.id,far]])
    const cuts=new Map([node,far].map(n=>[n.id,junctionLayout(n,roads)!]))
    const check=()=>checkRampFit(node,roads,cuts.get(node.id),nodes)
    expect(cuts.get(node.id)?.drawnRamp).toBeDefined()
    expect(cuts.get(far.id)?.drawnRamp).toBeDefined()
    if (x===2) return expect(check).toThrow(/匝道转弯过急/)
    check()
    checkRampFit(far,roads,cuts.get(far.id),nodes)
    const rows=clippedSections(ramp,cuts)!
    expect(rows[0].z).toBe(6)
    expect(rows.at(-1)!.z).toBe(0)
    for (const [i,s] of rows.entries()) {
      expect(s.nx*rows[0].nx+s.ny*rows[0].ny).toBeGreaterThanOrEqual(-1e-6)
      if (!i) continue
      const p=rows[i-1]
      expect(distance(p,s)).toBeGreaterThan(1.75*Math.hypot(p.nx-s.nx,p.ny-s.ny))
    }
  })

  it('旧普通切口的拐点和手柄按相邻路臂迁移，打开不改写快照',()=>{
    const {node,roads,ramp,origin,point}=fixture(6,true,1,false)
    ramp.centerLine=[origin,point(70,75)]
    ramp.length=polylineLength(ramp.centerLine)
    const ordinary=new Map(roads).set(ramp.id,{...ramp,profile:{...ramp.profile,id:'old',ramp:undefined}})
    const old=junctionLayout(node,ordinary)!
    node.polygonVertices=structuredClone(old.vertices)
    node.polygonVertices[5].x+=.5
    node.tangentHandles=junctionHandles(node)
    node.tangentHandles[5].length=2
    const saved=structuredClone(node)
    const next=junctionLayout(node,roads)!
    expect(next.drawnRamp).toBeDefined()
    const k=next.arms.findIndex(a=>a.id===old.arms[1].id)*3+2
    expect(next.adaptedNode!.polygonVertices[k].x).toBeCloseTo(next.vertices[k].x+.5)
    expect(next.adaptedNode!.tangentHandles![k].length).toBe(2)
    expect(junctionSurface(node,next)).not.toBeNull()
    expect(node).toEqual(saved)
  })

  it('先手调贯通主路再加匝道，原调整跟随外边而不挪动导流鼻',()=>{
    const {node,roads}=fixture(6,true,1,false)
    const before={...node,connectedSegmentIds:['main','back']}
    const old=junctionLayout(before,roads)!
    before.polygonVertices=structuredClone(old.vertices)
    before.polygonVertices[2].y+=1
    before.tangentHandles=junctionHandles(before)
    before.tangentHandles[2].length=2
    const next=junctionLayout(node,roads)!
    const updated=rebaseJunction(before,node,roads,roads)
    expect(updated.polygonVertices[2]).toEqual(next.vertices[2])
    expect(updated.polygonVertices[5].y).toBeCloseTo(next.vertices[5].y+1)
    expect(updated.tangentHandles![5].length).toBe(2)
    checkRampFit(updated,roads)
  })

  it('手调分流外边与切线后保留导流鼻、坡面、切口及重算位移',()=>{
    const {node,roads}=fixture(6,true,1,false)
    const layout=junctionLayout(node,roads)!
    node.polygonVertices=structuredClone(layout.vertices)
    const before=junctionSurface(node,layout)!
    node.polygonVertices[5].y+=1
    node.tangentHandles=junctionHandles(node)
    node.tangentHandles[5].length=2
    node.tangentHandles[5].direction.y=.2
    const mesh=junctionSurface(node,layout)!
    expect(mesh).not.toBeNull()
    expect(mesh.indices.length).toBe(before.indices.length)
    expect(mesh.positions).not.toEqual(before.positions)
    const updated=rebaseJunction(node,{...node,polygonVertices:layout.vertices},roads,roads)
    expect(updated.polygonVertices[5]).toEqual(node.polygonVertices[5])
    expect(junctionSurface(updated,junctionLayout(updated,roads)!)!.positions).toEqual(mesh.positions)
    // 不穿过对侧路缘，但会吞掉外车道。
    node.polygonVertices[5].y-=10
    expect(junctionSurface(node,layout)).toBeNull()
    node.polygonVertices[5].y-=100
    expect(junctionSurface(node,layout)).toBeNull()
  })
})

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
        expect(gap,branch.id).toBeCloseTo(.3,2)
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
      expect(Math.min(...clearance)).toBeCloseTo(.3,5)
      expect(rows.every((r,i)=>!i || r.arc>rows[i-1].arc)).toBe(true)
      expect(ramp.centerLine).toEqual(original)
    })
  }
})

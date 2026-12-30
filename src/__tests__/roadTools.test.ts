import {createPinia,setActivePinia} from 'pinia'
import {beforeEach,describe,expect,it} from 'vitest'
import {HistoryStack, RoadToolCommand} from '@/commands'
import {InsertRoadNodeCommand} from '@/commands/InsertRoadNodeCommand'
import {useRoadNetworkStore} from '@/stores/roadNetworkStore'
import {useTrafficRuleStore} from '@/stores/trafficRuleStore'
import {useSimulationStore} from '@/stores/simulationStore'
import {DEFAULT_PROFILE,rampProfile} from '@/utils/roadProfiles'
import {createSegmentFromPoints} from '@/utils/roadGeometry'
import {defaultRestriction} from '@/services/laneRestrictions'
import {connectionPaths,outsideLoop} from '@/services/roadConnections'
import {roadCycles,roadNodePath} from '@/services/roadNodePath'
import {distance,polylineLength} from '@/services/polylineGeometry'
import type {Point2D} from '@/types/road-network'

function fixture() {
  const road=useRoadNetworkStore(),rules=useTrafficRuleStore()
  function node(id:string,x:number,y:number,elevation=0) {
    road.addNode({id,position:{x,y},elevation,controlMode:'NONE',connectedSegmentIds:[],polygonVertices:[]})
  }
  function segment(id:string,start:string,end:string,via:Point2D[]=[],profile=DEFAULT_PROFILE) {
    const a=road.nodes.get(start)!,b=road.nodes.get(end)!
    road.addSegment(createSegmentFromPoints({id,startNodeId:start,endNodeId:end,profile,
      elevation:{startZ:a.elevation,endZ:b.elevation,mode:'GROUND'},centerLine:[a.position,...via,b.position]}))
  }
  const picks=(...ids:string[])=>ids.map(nodeId=>({nodeId}))
  let i=0
  const gen=()=>'new'+(++i)
  return {road,rules,node,segment,picks,gen}
}

describe('道路编辑多工具',()=>{
  beforeEach(()=>setActivePinia(createPinia()))

  it('U57 从共享节点找到两条闭环，按周长排列，支路和开口不入环',()=>{
    const {road,node,segment}=fixture()
    node('o',0,0); node('a',30,0); node('b',0,30)
    node('c',-60,0); node('d',0,-60); node('e',60,0)
    segment('oa','o','a'); segment('bo','b','o'); segment('ab','a','b')
    segment('oc','o','c'); segment('dc','d','c'); segment('od','o','d')
    segment('ae','a','e')
    expect(roadCycles(road,'o')).toEqual([['o','a','b'],['o','c','d']])
    expect(roadCycles(road,'a')).toEqual([['a','b','o']])
    expect(roadCycles(road,'e')).toEqual([])
    road.removeSegment('ab')
    expect(roadCycles(road,'a')).toEqual([])
  })

  it('U58 两侧相切接入异高单行路，闭环可遍历，原道路和限速保留',()=>{
    const {road,rules,node,segment,gen}=fixture()
    node('a',-120,-12); node('b',-60,0); node('c',60,0,4); node('d',120,-12,4)
    segment('ab','a','b',[],rampProfile(1))
    segment('cd','c','d',[],rampProfile(1))
    rules.setLaneRestriction({...defaultRestriction(road.lanes.get('ab:lane:0')!,rampProfile(1)),speedLimit:30})
    const before=road.serialize()
    const picks=[{nodeId:'b',segmentId:'ab'},{nodeId:'c',segmentId:'cd'}]
    const cmd=new RoadToolCommand('loop',picks,gen,25,true)
    const {preview}=cmd.plan()
    expect(preview).toHaveLength(6)
    const [entry,exit]=preview.slice(4)
    for (const [s,sign,i] of [[entry,1,1],[exit,-1,exit.centerLine.length-1]] as const) {
      const p=s.centerLine[i-1],q=s.centerLine[i]
      expect(Math.abs((q.y-p.y)/(q.x-p.x)-sign*.2)).toBeLessThan(.025)
    }
    expect(road.serialize()).toEqual(before)
    cmd.execute()
    const original=new Set(['a','b','c','d'])
    const arcs=[...road.segments.values()].filter(s=>!original.has(s.startNodeId) && !original.has(s.endNodeId))
    expect(arcs).toHaveLength(4)
    for (const s of arcs) {
      const ids=roadCycles(road,s.startNodeId,s.id)[0]
      expect(ids).toHaveLength(4)
      expect(arcs.some(next=>next.startNodeId===s.endNodeId)).toBe(true)
      expect(s.elevation.endZ).toBe(road.nodes.get(s.endNodeId)?.elevation)
    }
    expect(rules.laneRestrictions.get('ab:lane:0')?.speedLimit).toBe(30)
    const saved=road.serialize()
    cmd.undo()
    expect(road.serialize().segments).toEqual(before.segments)
    cmd.execute()
    expect(road.serialize().segments).toEqual(saved.segments)
  })

  it('U58 半径、坡度与同高穿插失败均不写入半圈',()=>{
    const {road,node,segment,gen}=fixture()
    node('a',-90,0); node('b',-50,0); node('c',50,0); node('d',90,0)
    segment('ab','a','b'); segment('cd','c','d')
    const ends=[{nodeId:'b',segmentId:'ab'},{nodeId:'c',segmentId:'cd'}]
    const apply=(r:number)=>new RoadToolCommand('loop',ends,gen,r,true).execute()
    expect(()=>apply(3)).toThrow(/半径/)
    expect(()=>apply(49)).toThrow(/半径/)
    road.updateNode('c',{elevation:30})
    expect(()=>apply(25)).toThrow(/坡度/)
    road.updateNode('c',{elevation:0})
    node('e',-10,-50); node('f',-10,50)
    segment('ef','e','f')
    const before=road.serialize()
    expect(()=>apply(25)).toThrow(/交叉/)
    expect(road.serialize()).toEqual(before)
  })

  it('U56 按中心线实长选路，跳过较少段的绕行、岔路，允许逆单行方向编辑',()=>{
    const {road,node,segment}=fixture()
    node('a',0,0); node('b',30,0); node('c',60,0); node('d',90,0)
    node('long',45,0); node('branch',30,20)
    segment('al','a','long',[{x:20,y:-60}]); segment('ld','long','d',[{x:70,y:-60}])
    segment('ab','a','b',[],rampProfile(1)); segment('cb','c','b'); segment('cd','c','d')
    segment('side','b','branch')
    expect(roadNodePath(road,'a','d')).toEqual(['a','b','c','d'])
    expect(roadNodePath(road,'d','a')).toEqual(['d','c','b','a'])
    expect(roadNodePath(road,'b','c')).toEqual(['b','c'])
  })

  it('U56 对称环路正反点击经过同一侧',()=>{
    const {road,node,segment}=fixture()
    node('a',0,0); node('b',30,20); node('c',30,-20); node('d',60,0)
    segment('ac','a','c'); segment('bd','b','d'); segment('ab','a','b'); segment('cd','c','d')
    const path=roadNodePath(road,'a','d')
    expect(path).toHaveLength(3)
    expect(roadNodePath(road,'d','a')).toEqual([...path].reverse())
  })

  it('U56 异层交叉不连通，孤立和缺失端点不参与路径',()=>{
    const {road,node,segment}=fixture()
    node('a',-20,0); node('b',20,0); node('c',0,-20,8); node('d',0,20,8); node('e',0,0)
    segment('ab','a','b'); segment('cd','c','d')
    for (const end of ['c','e','missing']) expect(roadNodePath(road,'a',end)).toEqual([])
  })

  it('U49 加点再移除，重组分段线并迁移外端箭头、禁转及连接器',()=>{
    const {road,rules,node,segment,picks,gen}=fixture()
    node('a',0,0); node('b',100,0); node('c',100,80)
    segment('ab','a','b'); segment('bc','b','c')
    const laneId='ab:lane:0'
    rules.setLaneRestriction({...defaultRestriction(road.lanes.get(laneId)!,DEFAULT_PROFILE),
      markingRanges:[{start:.25,end:.75,type:'NONE'}]})
    road.setLaneArrow({laneId,nodeId:'b',allowedDirections:['LEFT'],isManualOverride:true})
    rules.addTurnRestriction({nodeId:'b',fromSegmentId:'ab',toSegmentId:'bc',restriction:'NO_RIGHT'})
    rules.addLaneConnector({id:'link',fromLaneId:laneId,toLaneId:'bc:lane:0',fromAnchor:{x:50,y:0},toAnchor:{x:100,y:40}})
    new InsertRoadNodeCommand('ab',{x:50,y:0},'mid',gen).execute()
    const split=road.serialize(), prior=rules.captureSegmentRules()
    const cmd=new RoadToolCommand('remove',picks('mid'),gen)
    cmd.execute()
    expect(road.nodes.has('mid')).toBe(false)
    const merged=[...road.segments.values()].find(s=>s.startNodeId==='a')!
    expect(merged.centerLine).toHaveLength(2)
    const lane=merged.id+':lane:0'
    expect(rules.laneRestrictions.get(lane)?.markingRanges).toEqual([{start:.25,end:.75,type:'NONE'}])
    expect([...road.laneArrows.values()][0].laneId).toBe(lane)
    expect([...rules.turnRestrictions.values()][0].fromSegmentId).toBe(merged.id)
    expect(rules.laneConnectors.get('link')?.fromLaneId).toBe(lane)
    expect(rules.laneConnectors.get('link')?.fromAnchor.x).toBeCloseTo(50)
    cmd.undo()
    expect(road.serialize().segments).toEqual(split.segments)
    expect(rules.captureSegmentRules()).toEqual(prior)
  })

  it('U49 拒绝 OD、限速冲突和分支，不写入历史',async()=>{
    const {road,rules,node,segment,picks,gen}=fixture()
    node('a',0,0); node('b',50,0); node('c',100,0)
    segment('ab','a','b'); segment('bc','b','c')
    const history=new HistoryStack(),session=history.startSession()
    const run=()=>history.execute(new RoadToolCommand('remove',picks('b'),gen),session)
    useSimulationStore().setODMatrix({pairs:[{fromNodeId:'a',toNodeId:'b',volumePerHour:20}]})
    await expect(run()).rejects.toThrow(/OD/)
    useSimulationStore().setODMatrix({pairs:[]})
    rules.setLaneRestriction({...defaultRestriction(road.lanes.get('ab:lane:0')!,DEFAULT_PROFILE),speedLimit:25})
    const original=road.serialize()
    await expect(run()).rejects.toThrow(/规则不同/)
    expect(road.serialize()).toEqual(original)
    node('d',50,40); segment('bd','b','d')
    await expect(run()).rejects.toThrow(/两段/)
    expect(history.canUndo()).toBe(false)
  })

  it('U49 对称双向道路可以反向绘制，单行不得反接',()=>{
    const {road,node,segment,picks,gen}=fixture()
    node('a',0,0); node('b',50,0); node('c',100,0)
    segment('ab','a','b'); segment('cb','c','b')
    const command=new RoadToolCommand('remove',picks('b'),gen)
    expect(command.plan().preview[0].endNodeId).toBe('c')
    road.updateSegment('cb',{profile:rampProfile(1)})
    expect(()=>command.plan()).toThrow(/单行/)
  })

  it('U50 移动节点时保留支路和两端，拒绝压缩至不足 5 m',()=>{
    const {road,node,segment,picks,gen}=fixture()
    node('a',0,0); node('b',25,20); node('c',100,0); node('d',50,75)
    segment('ab','a','b'); segment('bc','b','c'); segment('db','d','b')
    const cmd=new RoadToolCommand('line',picks('a','b','c'),gen)
    cmd.execute()
    expect(road.segments.get('db')?.centerLine).toEqual([{x:50,y:75},{x:50,y:0}])
    cmd.undo()
    road.updateNode('c',{position:{x:8,y:0}})
    expect(()=>cmd.plan()).toThrow(/5m/)
  })

  it('U51 半径容不下路幅时原路保留',()=>{
    const {road,node,segment,picks,gen}=fixture()
    node('a',0,0); node('b',50,0); node('c',50,50)
    segment('ab','a','b'); segment('bc','b','c')
    const before=road.serialize()
    expect(()=>new RoadToolCommand('circle',picks('a','b','c'),gen,3).plan()).toThrow(/半径/)
    expect(road.serialize()).toEqual(before)
  })

  it('U52 按折线里程调坡，不改平面，检查旁支坡度',()=>{
    const {road,node,segment,picks,gen}=fixture()
    node('a',0,0); node('b',60,0); node('c',160,0,4)
    segment('ab','a','b',[{x:30,y:40}]); segment('bc','b','c')
    const cmd=new RoadToolCommand('slope',picks('c','b','a'),gen)
    const next=cmd.plan().network
    expect(next.nodes.get('b')?.elevation).toBeCloseTo(2)
    expect(next.segments.get('ab')?.centerLine).toEqual(road.segments.get('ab')?.centerLine)
    node('d',60,-20); segment('bd','b','d')
    expect(()=>cmd.plan()).toThrow(/坡度/)
  })

  it('U59 直角外绕沿两端切向转 270°，镜像和反选保持线位',()=>{
    for (const sign of [1,-1]) {
      const a={x:100,y:0}, b={x:0,y:sign*76}
      const u={x:1,y:0}, v={x:0,y:-sign}
      const [path]=connectionPaths('loop',a,u,b,v,4,50)
      expect(path[0]).toEqual(a)
      expect(path.at(-1)).toEqual(b)
      expect(path[1].x).toBeGreaterThan(a.x)
      expect(sign*path.at(-2)!.y).toBeGreaterThan(76)
      expect(polylineLength(path)).toBeCloseTo(76+75*Math.PI,1)
      const [reverse]=connectionPaths('loop',b,{x:0,y:sign},a,{x:-1,y:0},4,50)
      expect(reverse).toHaveLength(path.length)
      reverse.reverse().forEach((p,i)=>expect(distance(p,path[i])).toBeLessThan(1e-6))
    }
  })

  it('U59 斜向断头从三弧过渡到同圆，拖动半径可反算且切点无重叠',()=>{
    const a={x:100,y:0},u={x:1,y:0},v={x:.5,y:-Math.sqrt(3)/2}
    const b={x:-70*v.x,y:-70*v.y}
    const initial=outsideLoop(a,u,b,v,4)!
    for (const r of [35,70*Math.sqrt(3),150,100*Math.sqrt(3),190]) {
      const {handle}=outsideLoop(a,u,b,v,4,r)!
      expect(initial.radiusAt(handle)).toBeCloseTo(r,6)
      const [path]=connectionPaths('loop',a,u,b,v,4,r)
      for (let i=1;i<path.length;i++) expect(distance(path[i],path[i-1])).toBeGreaterThan(1e-7)
      for (let i=1;i<path.length-1;i++) {
        const p=path[i-1],q=path[i],s=path[i+1]
        const cosine=((q.x-p.x)*(s.x-q.x)+(q.y-p.y)*(s.y-q.y))/(distance(p,q)*distance(q,s))
        expect(cosine).toBeGreaterThan(Math.cos(.041))
      }
    }
  })

  it('U59 外绕接通单行路只增加一段，保留高差和限速，撤销恢复原断头',()=>{
    const {road,rules,node,segment,gen}=fixture()
    node('a',60,0); node('b',100,0); node('c',0,76,5); node('d',0,36,5)
    segment('ab','a','b',[],rampProfile(1))
    segment('cd','c','d',[],rampProfile(1))
    rules.setLaneRestriction({...defaultRestriction(road.lanes.get('ab:lane:0')!,rampProfile(1)),speedLimit:30})
    const picks=[{nodeId:'b',segmentId:'ab'},{nodeId:'c',segmentId:'cd'}]
    const cmd=new RoadToolCommand('loop',picks,gen,50)
    const before=road.serialize()
    const {preview}=cmd.plan()
    expect(preview).toHaveLength(1)
    cmd.execute()
    expect(road.nodes.size).toBe(4)
    expect(road.segments.size).toBe(3)
    const added=[...road.segments.values()].find(s=>s.startNodeId==='b')!
    expect(added.centerLine).toEqual(preview[0].centerLine)
    expect(added.elevation).toMatchObject({startZ:0,endZ:5})
    expect(rules.laneRestrictions.get('ab:lane:0')?.speedLimit).toBe(30)
    cmd.undo()
    expect(road.serialize().segments).toEqual(before.segments)
  })

  it('U53 非平行切线按指定半径接圆弧，两端保留直线',()=>{
    const [line]=connectionPaths('loop',{x:0,y:0},{x:1,y:0},{x:60,y:45},{x:0,y:1},4,15)
    expect(line[1]).toEqual({x:45,y:0})
    expect(line.at(-2)).toEqual({x:60,y:15})
    for (const p of line.slice(1,-1)) expect(distance(p,{x:45,y:15})).toBeCloseTo(15)
    expect(polylineLength(line)).toBeCloseTo(75+Math.PI*7.5,2)
  })

  it('U54 公切线两侧接顺，拒绝过小的半径',()=>{
    const a={x:0,y:0},b={x:100,y:60},u={x:1,y:0}
    const [line]=connectionPaths('connect',a,u,b,u,4,20)
    const i=line.findIndex((p,i)=>i>0 && distance(p,line[i-1])>10)
    expect(i).toBeGreaterThan(2)
    const theta=(i:number)=>Math.atan2(line[i].y-line[i-1].y,line[i].x-line[i-1].x)
    expect(Math.abs(theta(i-1)-theta(i))).toBeLessThan(.021)
    expect(Math.abs(theta(i+1)-theta(i))).toBeLessThan(.021)
    expect(()=>connectionPaths('connect',a,u,b,u,4,3)).toThrow(/半径/)
  })

  it('U55 曲线不反接单行，预览不写入，重做编号不漂移',()=>{
    const {road,node,segment,gen}=fixture()
    node('a',-50,0); node('b',0,0); node('c',80,30); node('d',130,30)
    segment('ab','a','b',[],rampProfile(1)); segment('cd','c','d',[],rampProfile(1))
    const ends=[{nodeId:'b',segmentId:'ab'},{nodeId:'c',segmentId:'cd'}]
    expect(()=>new RoadToolCommand('curve',[...ends].reverse(),gen).plan()).toThrow(/单行/)
    const cmd=new RoadToolCommand('curve',ends,gen,30)
    expect(cmd.plan().preview[0].centerLine).toHaveLength(65)
    expect(road.segments.size).toBe(2)
    cmd.execute()
    const saved=road.serialize()
    cmd.undo()
    cmd.execute()
    expect(road.serialize().segments).toEqual(saved.segments)
  })
})

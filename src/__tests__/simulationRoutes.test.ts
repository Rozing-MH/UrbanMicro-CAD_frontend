import { changeFlows, distribute, flowDirections, initialFlows } from '@/services/directionalFlow'
import { buildRoutes } from '@/services/simulationRoutes'
import type { TopologyData } from '@/types/road-network'
import type { RuleData, TrafficRuleSetData } from '@/types/traffic-rule'
import { DEFAULT_VEHICLE_MIX, type VehicleType } from '@/types/simulation'
import { DEFAULT_PROFILE } from '@/utils/roadProfiles'

function network() {
  const topology: TopologyData = { version:1, segments:[], nodes:[], lanes:[], laneArrows:[], halfEdges:[] }
  const rules: RuleData = { ruleSets:[], odConfig:{ pairs:[], vehicleMix:DEFAULT_VEHICLE_MIX } }
  function node(id: string, x: number, y = 0) {
    topology.nodes.push({id, position:{x,y}, controlMode:'NONE', connectedSegmentIds:[], elevation:0, polygonVertices:[]})
    const set: TrafficRuleSetData = {nodeId:id, nodeControlMode:'NONE', crosswalkEnabled:false, laneArrows:[],
      laneConnectors:[], turnRestrictions:[], laneRestrictions:[], trafficLight:null}
    rules.ruleSets.push(set)
    return set
  }
  function road(id: string, from: string, to: string, length?: number) {
    const endpoints = [from,to].map(n => topology.nodes.find(item => item.id === n)!)
    for (const n of endpoints) n.connectedSegmentIds.push(id)
    const [a,b] = endpoints.map(n => n.position)
    topology.segments.push({id, startNodeId:from, endNodeId:to, centerLine:[a,b], profile:DEFAULT_PROFILE,
      length:length ?? Math.hypot(a.x-b.x,a.y-b.y), isCurved:false, elevation:{mode:'GROUND',startZ:0,endZ:0}})
    const lane = {...DEFAULT_PROFILE.lanes[0], id, segmentId:id, index:0}
    topology.lanes.push(lane)
    return lane
  }
  function connect(at: TrafficRuleSetData, from: string, to: string) {
    at.laneConnectors.push({id:from+'-'+to, fromLaneId:from, toLaneId:to, fromAnchor:{x:0,y:0}, toAnchor:{x:1,y:0}})
  }
  function compile() {
    const graph = buildRoutes(topology,rules)
    return (from: string, to?: string, type: VehicleType = 'CAR', blocked = '') => {
      const result = graph.plan(from,to,type,id => graph.lanes.get(id)!.physicalId !== blocked,() => 0)
      if (typeof result === 'string') return result
      return result.map(r => {
        const l = graph.lanes.get(r.laneId)!
        return (l.reverse ? '-' : '') + l.physicalId
      })
    }
  }
  return { node, road, connect, compile, topology, rules }
}

describe('U11 方向车流', () => {
  it('仅列出可达出口，遵守单行和禁转', () => {
    const {node,road,connect,topology,rules}=network()
    node('n',0,-90)
    const center=node('c',0)
    node('w',-90)
    node('e',90)
    road('in','n','c')
    road('out','c','w')
    road('blocked','c','e')
    connect(center,'in','out')
    connect(center,'in','blocked')
    center.turnRestrictions.push({nodeId:'c',fromSegmentId:'in',toSegmentId:'blocked',restriction:'NO_LEFT'})
    const {entries,labels}=flowDirections(topology,rules,DEFAULT_VEHICLE_MIX)
    expect(labels.get('n')).toBe('北')
    expect(entries).toEqual([{id:'n',exits:['w']}])
  })

  it('按比例分配保留总数，归零仍是显式 OD，修改不影响手工记录', () => {
    expect(distribute(501,[1,2])).toEqual([167,334])
    expect(distribute(100,[0,0,0])).toEqual([33,34,33])
    const rows = initialFlows([{id:'n',exits:['e','s','w']}],0)
    expect(rows).toHaveLength(3)
    const manual={fromNodeId:'n',toNodeId:'internal',volumePerHour:36}
    const updated=changeFlows([...rows,manual],'n',new Map([['w',210]]))
    expect(updated.map(p=>p.volumePerHour)).toEqual([0,0,36,210])
    expect(updated).toContainEqual(manual)
  })
})

describe('S01 directed departure planning', () => {
  it('U01 defaults to a network entrance and backtracks out of a cycle without changing explicit OD', () => {
    const {node,road,connect,topology,rules} = network()
    node('a',-100)
    const b = node('b',0), c = node('c',100)
    node('d',200)
    road('in','a','b')
    road('ramp','b','c')
    road('back','c','b')
    road('out','c','d')
    connect(b,'in','ramp')
    connect(c,'ramp','back')
    connect(b,'back','ramp')
    connect(c,'ramp','out')
    const graph = buildRoutes(topology,rules)
    expect([...graph.defaultStarts.keys()]).toEqual(['a'])
    function route(random: number, to?: string) {
      const path = graph.plan('a',to,'CAR',()=>true,()=>random)
      if (typeof path==='string') throw Error(path)
      return path.map(p=>graph.lanes.get(p.laneId)!.physicalId)
    }
    expect(route(0)).toEqual(['in','ramp','out'])
    expect(route(.999)).toEqual(['in','ramp','out'])
    expect(route(.999,'b')).toEqual(['in'])
  })
  it('enforces manual arrows and bans even when given unfiltered connectors', () => {
    const {node, road, connect, compile, topology} = network()
    node('w',-10)
    const hub = node('c',0)
    node('e',10)
    node('n',0,-10)
    road('in','w','c')
    road('straight','c','e')
    road('left','c','n')
    connect(hub,'in','straight')
    connect(hub,'in','left')
    expect(compile()('w','n')).toEqual(['in','left'])
    topology.laneArrows.push({laneId:'in', nodeId:'c', isManualOverride:true, allowedDirections:['STRAIGHT']})
    expect(compile()('w','n')).toBe('NO_ROUTE')
    expect(compile()('w','e')).toEqual(['in','straight'])
    topology.laneArrows.length = 0
    hub.turnRestrictions.push({nodeId:'c', fromSegmentId:'in', toSegmentId:'left', restriction:'NO_LEFT'})
    expect(compile()('w','n')).toBe('NO_ROUTE')
    hub.laneConnectors.shift()
    expect(compile()('w','e')).toBe('NO_ROUTE')
    expect(compile()('w')).toBe('NO_ROUTE')
  })

  it('U41 excludes internal sources and tries a complete path after a dead end or cycle', () => {
    const {node,road,connect,compile,topology,rules}=network()
    node('a',-100)
    const b=node('b',0), c=node('c',50)
    node('d',120)
    const entry=road('entry','a','b')
    topology.lanes.unshift({...entry,id:'dead',index:1})
    road('branch','b','c')
    road('return','c','b')
    road('out','c','d')
    connect(b,'entry','branch')
    connect(c,'branch','return')
    connect(b,'return','branch')
    expect([...buildRoutes(topology,rules).defaultStarts.keys()]).toEqual(['a'])
    expect(compile()('b')).toBe('NO_OUTLET')
    expect(compile()('a')).toBe('NO_ROUTE')
    expect(compile()('b','c')).toEqual(['branch'])
    connect(c,'branch','out')
    expect(compile()('a')).toEqual(['entry','branch','out'])
  })

  it('U41 tries a second branch when a short approach has no space on the first route',()=>{
    const {node,road,connect,topology,rules}=network()
    node('a',-5)
    const b=node('b',0)
    node('c',60); node('d',0,60)
    road('in','a','b'); road('full','b','c'); road('free','b','d')
    connect(b,'in','full'); connect(b,'in','free')
    const graph=buildRoutes(topology,rules)
    const path=graph.plan('a',undefined,'CAR',(_,route)=>!route?.some(p=>graph.lanes.get(p.laneId)!.physicalId==='full'),()=>0)
    expect(typeof path!=='string' && graph.lanes.get(path[1].laneId)?.physicalId).toBe('free')
  })

  it('U41 does not invent default origins in a closed network',()=>{
    const {node,road,connect,topology,rules}=network()
    const a=node('a',0), b=node('b',60), c=node('c',30,50)
    road('ab','a','b'); road('bc','b','c'); road('ca','c','a')
    connect(a,'ca','ab'); connect(b,'ab','bc'); connect(c,'bc','ca')
    expect(buildRoutes(topology,rules).defaultStarts.size).toBe(0)
  })

  it('routes BOTH in both directions through the correct end and rejects reverse one-way OD', () => {
    const {node, road, connect, compile} = network()
    node('a',0)
    const b = node('b',10)
    node('c',20)
    node('d',30)
    road('one','a','b').direction = 'BOTH'
    road('two','b','c').direction = 'BOTH'
    road('three','c','d')
    connect(b,'one','two')
    connect(b,'two','one')
    const plan = compile()
    expect(plan('a','c')).toEqual(['one','two'])
    expect(plan('c','a')).toEqual(['-two','-one'])
    expect(plan('d','c')).toBe('NO_OUTLET')
    expect(plan('a','a')).toBe('INVALID_OD')
    expect(plan('','a')).toBe('INVALID_OD')
  })

  it('selects the shortest complete route and rechecks entrance occupancy for cached OD', () => {
    const {node, road, connect, compile} = network()
    node('a',0)
    const b = node('b',10)
    node('c',20)
    road('first','a','b')
    road('long','b','c',50)
    road('second','a','b',20)
    road('short','b','c')
    connect(b,'first','long')
    connect(b,'second','short')
    const plan = compile()
    expect(plan('a','c')).toEqual(['second','short'])
    expect(plan('a','c','CAR','second')).toEqual(['first','long'])
    expect(plan('a','c')).toEqual(['second','short'])
  })

  it('distinguishes unreachable paths from vehicle restrictions and searches beyond the first lane', () => {
    const {node, road, connect, compile} = network()
    node('a',0)
    const b = node('b',10)
    node('c',20)
    road('bus','a','b').type = 'BUS'
    road('mixed','a','b')
    road('end','b','c')
    connect(b,'bus','end')
    const plan = compile()
    expect(plan('a','b')).toEqual(['mixed'])
    expect(plan('a','c')).toBe('RESTRICTED')
    expect(plan('a','c','BUS')).toEqual(['bus','end'])
    expect(plan('a','c')).toBe('RESTRICTED')
    connect(b,'mixed','end')
    expect(compile()('a','c')).toEqual(['mixed','end'])
  })

  it('does not cut off a reachable destination after 500 lanes', () => {
    const {node, road, connect, compile} = network()
    let previous = node('0',0)
    for (let i=1; i<=503; i++) {
      const next = node(String(i),i*10)
      road('r'+i,String(i-1),String(i))
      if (i>1) connect(previous,'r'+(i-1),'r'+i)
      previous = next
    }
    expect(compile()('0','503')).toHaveLength(503)
  })
})

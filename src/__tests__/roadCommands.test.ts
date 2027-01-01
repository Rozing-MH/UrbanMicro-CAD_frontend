import { createPinia, setActivePinia } from 'pinia'
import { HistoryStack } from '@/commands/HistoryStack'
import { installRoadEditing, readRoadEditing, roadEditing } from '@/services/roadEditing'
import { JoinRampCommand } from '@/commands/JoinRampCommand'
import { InsertRoadNodeCommand } from '@/commands/InsertRoadNodeCommand'
import { readSection } from '@/services/legacySection'
import { approachPlan, laneLayout, mainRoadProfile, rampProfile, sectionWidth } from '@/utils/roadProfiles'
import { triangulateRibbon } from '@/adapters/DelaunayTriangulator'
import { roadSections } from '@/services/roadElevation'
import { BUILT_IN_PROFILES } from './systemSections'
import { DEFAULT_PROFILE } from '@/utils/roadProfiles'
import {
  BatchDeleteCommand,
  DeleteSegmentCommand,
  DrawRoadCommand,
  MoveNodeCommand,
  AdjustNodeCommand,
  SetCrosswalkCommand,
  SetCrossSectionCommand,
  SetElevationCommand,
  UpdateNodeCommand,
  SetTurnRestrictionCommand,
  SetLaneArrowCommand,
  SetLaneConnectorCommand,
  SetLaneRestrictionCommand,
  SetNodeControlModeCommand,
  AddTrafficLightCommand,
  RemoveSignalStepCommand,
  UpgradeSegmentCommand,
} from '@/commands/roadCommands'
import { useCrossSectionEditorStore } from '@/stores/crossSectionEditorStore'
import { useRoadNetworkStore } from '@/stores/roadNetworkStore'
import { useTrafficRuleStore } from '@/stores/trafficRuleStore'
import { useSimulationStore } from '@/stores/simulationStore'
import type {
  CrossSectionProfile,
  LaneArrow,
  LaneConfig,
  RoadNode,
  RoadSegment,
} from '@/types/road-network'
import type { Crosswalk, LaneConnector, LaneRestriction } from '@/types/traffic-rule'

function makeProfile(laneCount: number): CrossSectionProfile {
  const lanes: LaneConfig[] = Array.from({ length: laneCount }, (_, index): LaneConfig => ({
    id: `l${index}`,
    width: 3.5,
    type: 'CAR',
    direction: index === 0 ? 'FORWARD' : 'BACKWARD',
  }))
  return {
    id: `test-${laneCount}lane`,
    name: `Test ${laneCount}-lane road`,
    lanes,
    median: { width: 0, type: 'NONE' },
    sidewalk: { leftWidth: 1.5, rightWidth: 1.5, hasCurb: true },
    totalWidth: laneCount * 3.5 + 3,
  }
}

function makeNode(id: string, x: number, y = 0): RoadNode {
  return {
    id,
    position: { x, y },
    elevation: 0,
    controlMode: 'NONE',
    connectedSegmentIds: [],
    polygonVertices: [],
  }
}

function makeSegment(
  id: string,
  startNodeId: string,
  endNodeId: string,
  profile: CrossSectionProfile = makeProfile(2),
): RoadSegment {
  return {
    id,
    startNodeId,
    endNodeId,
    centerLine: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
    ],
    profile,
    elevation: { startZ: 0, endZ: 0, mode: 'GROUND' },
    isCurved: false,
    length: 100,
  }
}

function makeRestriction(laneId: string, speedLimit = 40): LaneRestriction {
  return {
    laneId,
    speedLimit,
    allowedVehicleTypes: ['CAR'],
    allowLeftChange: true,
    allowRightChange: true,
    markingType: 'SOLID_WHITE',
    isBusOnly: false,
  }
}

function makeArrow(laneId: string, nodeId: string): LaneArrow {
  return {
    laneId,
    nodeId,
    allowedDirections: ['STRAIGHT'],
    isManualOverride: true,
  }
}

function makeConnector(id: string, fromLaneId: string, toLaneId: string): LaneConnector {
  return {
    id,
    fromLaneId,
    toLaneId,
    fromAnchor: { x: 0, y: 0 },
    toAnchor: { x: 1, y: 1 },
  }
}

/** Seeds nodes n1/n2 plus segment s1 and returns the created stores. */
function seedNetwork(profile?: CrossSectionProfile) {
  const road = useRoadNetworkStore()
  const rules = useTrafficRuleStore()
  road.addNode(makeNode('n1', 0))
  road.addNode(makeNode('n2', 100))
  road.addSegment(makeSegment('s1', 'n1', 'n2', profile))
  return { road, rules }
}

describe('road commands', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('U77-C 断面副本调宽保留导向序号，增删和反向后清除失效配对',()=>{
    const base=BUILT_IN_PROFILES.find(p=>p.id==='viaduct-approach')!
    const editor=useCrossSectionEditorStore()
    editor.startEditing(base)
    editor.updateLane(3,{width:3.6})
    expect(editor.buildProfile()?.junctionGuides).toEqual({atStart:true,dividers:[0,2]})
    editor.removeLane(3)
    expect(editor.buildProfile()?.junctionGuides).toBeUndefined()
    editor.startEditing(base)
    editor.addLane()
    expect(editor.buildProfile()?.junctionGuides).toBeUndefined()
    editor.startEditing(base)
    editor.updateLane(3,{direction:'FORWARD'})
    expect(editor.buildProfile()?.junctionGuides).toBeUndefined()
    expect(base.junctionGuides).toEqual({atStart:true,dividers:[0,2]})
  })

  it('U45 在曲线采样点加节点，按里程切标线，端点箭头只留在相邻子段',async()=>{
    const {road,rules}=seedNetwork(rampProfile(2))
    const line=[{x:0,y:0},{x:25,y:8},{x:50,y:10},{x:75,y:8},{x:100,y:0}]
    const length=2*(Math.hypot(25,8)+Math.hypot(25,2))
    road.updateSegment('s1',{centerLine:line,length,isCurved:true,controlPoint:{x:50,y:20}})
    road.setLaneArrow(makeArrow('s1:lane:0','n2'))
    rules.setLaneRestriction({...makeRestriction('s1:lane:0'),markingRanges:[{start:.25,end:.75,type:'NONE'}]})
    const stack=new HistoryStack(), session=stack.startSession()
    let id=0
    const add=(x:number,y:number)=>stack.execute(new InsertRoadNodeCommand('s1',{x,y},'mid',()=>String(++id)),session)
    await expect(add(1,0)).rejects.toThrow(/5m/)
    expect(road.nodes.size).toBe(2)
    await add(50,11)
    expect(road.getNode('mid')?.position).toEqual(line[2])
    expect(road.getSegment('1')?.centerLine).toEqual(line.slice(0,3))
    expect(road.getSegment('2')?.centerLine).toEqual(line.slice(2))
    expect([...road.laneArrows.values()]).toEqual([makeArrow('2:lane:0','n2')])
    expect(rules.laneRestrictions.get('1:lane:0')?.markingRanges).toEqual([{start:.5,end:1,type:'NONE'}])
    expect(rules.laneRestrictions.get('2:lane:0')?.markingRanges).toEqual([{start:0,end:.5,type:'NONE'}])
    await stack.undo(session)
    expect(road.getSegment('s1')?.controlPoint).toEqual({x:50,y:20})
    expect(road.laneArrows.size).toBe(1)
    await stack.redo(session)
    expect(road.getNode('mid')?.connectedSegmentIds).toEqual(['1','2'])
  })

  it.each(BUILT_IN_PROFILES.filter(p=>approachPlan(p)))('U42 $id 偏心方向、进口分道和禁转',profile=>{
    const plan=approachPlan(profile)!
    const old = approachPlan(readSection({...profile,approach:undefined}))
    expect(old?.turns).toEqual(plan.turns)
    expect(old?.atStart).toBe(plan.atStart)
    const {road,rules}=seedNetwork(profile)
    const hub=plan.atStart?'n1':'n2'
    const x=plan.atStart?0:100, sign=plan.atStart?-1:1
    const approachCount=plan.turns.length, out=profile.lanes.length-approachCount
    expect(profile.totalWidth).toBe(sectionWidth(profile))
    expect(laneLayout(profile).medianCenter).toBe(-sign*(approachCount-out)*1.75)
    for(const [id,dx,dy] of [['left',0,-100],['ahead',100,0],['right',0,100]] as const){
      road.addNode(makeNode(id,x+dx*sign,dy*sign))
      const link=makeSegment(id,hub,id,mainRoadProfile(6))
      link.centerLine=[{x,y:0},{x:x+dx*sign,y:dy*sign}]
      road.addSegment(link)
    }
    function incoming() {
      return [...rules.movements.junctions.get(hub)!.incoming.values()].filter(r=>r.lane.segmentId==='s1')
        .sort((a,b)=>sign*(b.lane.index-a.lane.index))
    }
    expect(incoming().map(r=>r.directions)).toEqual(plan.turns)
    expect(rules.laneConnectors.size).toBe(0)
    rules.addTurnRestriction({nodeId:hub,fromSegmentId:'s1',toSegmentId:'left',restriction:'NO_LEFT'})
    expect(incoming().every(r=>!r.directions.includes('LEFT'))).toBe(true)
    expect(incoming().at(-1)!.directions).toContain('RIGHT')
  })

  it('U42 upstream lanes feed the new left and right turn pockets',()=>{
    const {road,rules}=seedNetwork(mainRoadProfile(4))
    const profile=BUILT_IN_PROFILES.find(p=>p.id==='approach-4-2-end')!
    road.addNode(makeNode('n3',200))
    const link=makeSegment('widen','n2','n3',profile)
    link.centerLine=[{x:100,y:0},{x:200,y:0}]
    road.addSegment(link)
    const rows=rules.movements.junctions.get('n2')!.incoming
    expect(rows.get('s1:lane:1')!.exits).toEqual(['widen:lane:3','widen:lane:2'])
    expect(rows.get('s1:lane:0')!.exits).toEqual(['widen:lane:1','widen:lane:0'])
  })

  it('T02 derives dedicated access and boundary markings without persisting defaults', () => {
    const profile = structuredClone(BUILT_IN_PROFILES[1])
    profile.lanes[2].type = 'TRAM'
    profile.lanes[3].type = 'BIKE'
    const { rules } = seedNetwork(profile)
    const sim = useSimulationStore()
    const input = () => rules.simulationInput(sim.odMatrix, sim.vehicleMix).rules.ruleSets[0].laneRestrictions
    const defaults = input().map(x => x.restriction)
    expect(defaults.map(r => r.allowedVehicleTypes)).toEqual([
      ['BUS'], ['CAR','BUS','TRUCK','BIKE','TRAM'], ['TRAM'], ['BIKE'],
    ])
    expect(defaults.map(r => [r.markingType, r.allowLeftChange, r.allowRightChange])).toEqual([
      ['DASHED_WHITE',true,true], ['SOLID_YELLOW',false,false],
      ['DASHED_WHITE',true,true], ['SOLID_WHITE',false,false],
    ])
    expect(rules.serialize().ruleSets).toEqual([])
    rules.setLaneRestriction({ ...defaults[0], isBusOnly:false, allowedVehicleTypes:['CAR'], speedLimit:25 })
    expect(input()[0].restriction).toMatchObject({ allowedVehicleTypes:['CAR'], speedLimit:25, isBusOnly:false })
    expect(rules.serialize().ruleSets[0].laneRestrictions).toHaveLength(1)
  })

  it('T02 normalizes legacy bus flags and unrestricted lists, then resets and replays the override', () => {
    const { rules } = seedNetwork()
    const laneId = 's1:lane:1'
    rules.setLaneRestriction({ ...makeRestriction(laneId), allowedVehicleTypes:[] })
    expect(rules.laneRestrictions.get(laneId)?.allowedVehicleTypes).toHaveLength(5)
    rules.setLaneRestriction({ ...makeRestriction(laneId), isBusOnly:true })
    const reset = new SetLaneRestrictionCommand({ laneId, reset:true })
    reset.execute()
    expect(rules.laneRestrictions.size).toBe(0)
    reset.undo()
    expect(rules.laneRestrictions.get(laneId)).toMatchObject({ allowedVehicleTypes:['BUS'], isBusOnly:true })
    reset.execute()
    expect(rules.laneRestrictions.size).toBe(0)
  })

  it('T02 preserves ambiguous or missing crossing positions without assigning them to another arm', () => {
    const { road, rules } = seedNetwork()
    const sim = useSimulationStore()
    const east: Crosswalk = { nodeId:'n1', id:'old', position:'EAST', isActive:true }
    rules.addCrosswalk(east)
    rules.addCrosswalk({ ...east, id:'missing', position:'NORTH' })
    const input = () => rules.simulationInput(sim.odMatrix, sim.vehicleMix).rules.ruleSets.find(s => s.nodeId === 'n1')
    expect(input()?.crosswalks).toEqual([east])
    road.addNode(makeNode('n3',100,20))
    road.addSegment({ ...makeSegment('s2','n1','n3'), centerLine:[{x:0,y:0},{x:100,y:20}] })
    expect(input()).toMatchObject({ crosswalkEnabled:false, crosswalks:[] })
    expect(rules.serialize().ruleSets[0].crosswalks).toHaveLength(2)
  })

  it('U35 joins coincident road ends explicitly, keeps restrictions and blocks unsafe joins atomically',async()=>{
    const {road,rules}=seedNetwork(rampProfile(1))
    const sim=useSimulationStore()
    road.addNode({...makeNode('high',100),elevation:10})
    road.addNode({...makeNode('far',200),elevation:10})
    road.addSegment({...makeSegment('host','high','far',rampProfile(1)),centerLine:[{x:100,y:0},{x:200,y:0}],
      elevation:{mode:'BRIDGE',startZ:10,endZ:10}})
    const stack=new HistoryStack(), session=stack.startSession()
    const join=()=>stack.execute(new JoinRampCommand('s1','n2','high'),session)
    const before=road.serialize()
    await expect(join()).rejects.toThrow(/坡度超限/)
    expect(road.serialize()).toEqual(before)
    expect(stack.canUndo()).toBe(false)
    new SetElevationCommand('host',{mode:'BRIDGE',startZ:6,endZ:6}).execute()
    rules.setLaneRestriction(makeRestriction('s1:lane:0',35))
    sim.setODMatrix({pairs:[{fromNodeId:'n1',toNodeId:'n2',volumePerHour:65}]})
    await expect(join()).rejects.toThrow(/OD/)
    sim.setODMatrix({pairs:[]})
    rules.addCrosswalk({id:'cw',nodeId:'n2',position:'WEST',isActive:true})
    await expect(join()).rejects.toThrow(/交规/)
    rules.removeCrosswalk('cw')
    await join()
    expect(road.getNode('n2')).toBeUndefined()
    expect(road.getSegment('s1')?.elevation).toEqual({mode:'BRIDGE',startZ:0,endZ:6})
    expect(road.getNode('high')?.connectedSegmentIds).toContain('s1')
    expect(road.halfEdges.get('s1:he:backward')?.originNodeId).toBe('high')
    await stack.undo(session)
    expect(road.halfEdges.get('s1:he:backward')?.originNodeId).toBe('n2')
    await stack.redo(session)
    expect(rules.laneRestrictions.get('s1:lane:0')?.speedLimit).toBe(35)
  })

  it('D114 既有 4m 短段按实际中心线比较，可手调和延长，禁止缩短，换预设后仍能重做',async()=>{
    const {road,rules}=seedNetwork()
    road.updateNode('n2',{position:{x:4,y:0}})
    road.updateSegment('s1',{centerLine:[{x:0,y:0},{x:4,y:0}],length:4})
    rules.setLaneRestriction(makeRestriction('s1:lane:0',35))
    const stack=new HistoryStack(), session=stack.startSession()
    const move=(x:number)=>new MoveNodeCommand('n2',{x:4,y:0,z:.16},{x,y:0,z:.16})
    await stack.execute(new UpdateNodeCommand('n2',{elevation:.16}),session)
    await expect(stack.execute(move(3.9),session)).rejects.toThrow(/缩短/)
    await stack.execute(move(4.5),session)
    await stack.undo(session)
    await stack.undo(session)
    expect(road.getNode('n2')!.elevation).toBe(0)
    const original=roadEditing
    try {
      installRoadEditing(readRoadEditing({...original,slopeLimits:{...original.slopeLimits,GROUND:2}}))
      await stack.redo(session)
      await stack.redo(session)
      expect(road.getSegment('s1')).toMatchObject({length:4.5,elevation:{endZ:.16}})
      expect(rules.laneRestrictions.get('s1:lane:0')?.speedLimit).toBe(35)
      await expect(stack.execute(new UpdateNodeCommand('n2',{elevation:.17}),session)).rejects.toThrow(/坡度超限/)
      await expect(stack.execute(new UpdateNodeCommand('n2',{elevation:-.16}),session)).rejects.toThrow(/坡度超限/)
    } finally {
      installRoadEditing(original)
    }
  })

  it('G02 updates a shared summit atomically, validates both slopes and restores mesh and rules', async () => {
    const { road, rules } = seedNetwork()
    road.addNode(makeNode('n3', 150))
    road.addSegment({ ...makeSegment('s2','n2','n3'), centerLine: [{x:100,y:0},{x:150,y:0}], length:50 })
    rules.setLaneRestriction(makeRestriction('s2:lane:0'))
    const history = new HistoryStack()
    const session = history.startSession()
    const profile = road.getSegment('s1')!.elevation
    const mesh = triangulateRibbon(roadSections(road.getSegment('s1')!.centerLine, profile),5)
    road.rebuildSegmentMeshData('s1',mesh)
    const heights = () => [road.getSegment('s1')!.elevation.endZ, road.getNode('n2')!.elevation, road.getSegment('s2')!.elevation.startZ]
    const version = road.topologyVersion
    await expect(history.execute(new SetElevationCommand('s1', { ...profile, endZ:3 }), session)).rejects.toThrow(/s2.*坡度超限/)
    expect(road.topologyVersion).toBe(version)
    expect(history.canUndo()).toBe(false)
    expect(heights()).toEqual([0,0,0])
    await history.execute(new SetElevationCommand('s1', { ...profile, endZ:2.5 }), session)
    expect(heights()).toEqual([2.5,2.5,2.5])
    expect(road.getSegment('s1')?.meshData).toBeUndefined()
    await history.execute(new UpdateNodeCommand('n2', {elevation:-2}), session)
    expect(heights()).toEqual([-2,-2,-2])
    await history.undo(session)
    expect(heights()).toEqual([2.5,2.5,2.5])
    await history.undo(session)
    expect(heights()).toEqual([0,0,0])
    expect(road.getSegment('s1')?.meshData).toEqual(mesh)
    await history.redo(session)
    await history.redo(session)
    expect(heights()).toEqual([-2,-2,-2])
    expect(rules.laneRestrictions.get('s2:lane:0')?.speedLimit).toBe(40)
  })

  it('G02 rejects lowering a bridge to an unconnected at-grade crossing', () => {
    const { road } = seedNetwork()
    road.addNode({ ...makeNode('a',50,-100), elevation:5 })
    road.addNode({ ...makeNode('b',50,100), elevation:5 })
    road.addSegment({ ...makeSegment('bridge','a','b'), centerLine:[{x:50,y:-100},{x:50,y:100}],
      length:200, elevation:{ startZ:5,endZ:5,mode:'BRIDGE' } })
    const cmd = new SetElevationCommand('bridge', {startZ:0,endZ:0,mode:'GROUND'})
    expect(() => cmd.execute()).toThrow(/新增交叉/)
    expect(road.getNode('a')?.elevation).toBe(5)
    expect(road.getSegment('bridge')?.elevation.endZ).toBe(5)
  })

  describe('DrawRoadCommand', () => {
    it('adds nodes, segment and lanes on execute and removes them on undo', () => {
      const road = useRoadNetworkStore()
      const startNode = makeNode('n1', 0)
      const endNode = makeNode('n2', 100)
      const command = new DrawRoadCommand(
        makeSegment('s1', 'n1', 'n2'),
        startNode,
        endNode,
        true,
        true,
      )

      command.execute()
      expect(road.nodes.size).toBe(2)
      expect(road.segments.size).toBe(1)
      expect(road.getLanesBySegment('s1')).toHaveLength(2)

      command.undo()
      expect(road.nodes.size).toBe(0)
      expect(road.segments.size).toBe(0)
      expect(road.lanes.size).toBe(0)
      expect(road.halfEdges.size).toBe(0)
    })
  })

  describe('DeleteSegmentCommand', () => {
    it('R06 removes orphan controls and OD, prunes surviving signal references, and restores both', async () => {
      const { road, rules } = seedNetwork()
      const sim = useSimulationStore()
      road.addNode(makeNode('n3', 200))
      road.addSegment({ ...makeSegment('s2', 'n2', 'n3'), centerLine: [{ x: 100, y: 0 }, { x: 200, y: 0 }] })
      rules.addLaneConnector(makeConnector('out', 's1:lane:0', 's2:lane:0'))
      rules.addLaneConnector(makeConnector('in', 's2:lane:1', 's1:lane:1'))
      rules.addTurnRestriction({ nodeId:'n2', fromSegmentId:'s2', toSegmentId:'s1', restriction:'NO_LEFT' })
      rules.setLaneRestriction(makeRestriction('s1:lane:1'))
      rules.setLaneRestriction(makeRestriction('s2:lane:0', 30))
      road.setLaneArrow(makeArrow('s1:lane:0', 'n2'))
      road.setLaneArrow(makeArrow('s2:lane:1', 'n2'))
      for (const nodeId of ['n1', 'n2']) {
        rules.addCrosswalk({ id:nodeId, nodeId, position:'WEST', isActive:true })
        road.updateNode(nodeId, { controlMode:'TRAFFIC_LIGHT' })
        rules.addTrafficLight({
          id:nodeId, nodeId, strategy:'ACTUATED', currentStepIndex:0, timeInCurrentStep:2,
          sensors:[{id:'gone', laneId:'s1:lane:0', detectionZoneLength:5},
            {id:'keep', laneId:'s2:lane:1', detectionZoneLength:4}],
          steps:[{id:'phase', greenLanes:['s1:lane:0','s2:lane:1'], minGreenTime:5, maxGreenTime:10,
            yellowTime:2, allRedTime:1, sensorBindings:[{sensorId:'gone', extensionSeconds:3},
              {sensorId:'keep', extensionSeconds:2}]}],
        })
      }
      const pairs = ['n1','n2'].map(fromNodeId => ({fromNodeId, toNodeId:'n3', volumePerHour:60}))
      sim.setODMatrix({pairs})
      const state = () => {
        const {version, ...graph} = road.serialize()
        return JSON.parse(JSON.stringify({graph, rules:rules.serialize(sim.odMatrix)}))
      }
      const before = state()
      const stack = new HistoryStack()
      const session = stack.startSession()
      await stack.execute(new DeleteSegmentCommand('s1'), session)
      expect([...rules.trafficLights.keys()]).toEqual(['n2'])
      expect([...rules.crosswalks.keys()]).toEqual(['n2'])
      expect(sim.odMatrix.pairs).toEqual([pairs[1]])
      expect(rules.trafficLights.get('n2')).toMatchObject({
        steps:[{greenLanes:['s2:lane:1'], sensorBindings:[{sensorId:'keep'}]}],
        sensors:[{id:'keep', laneId:'s2:lane:1'}],
      })
      expect(rules.laneConnectors.size + rules.turnRestrictions.size).toBe(0)
      expect([...rules.laneRestrictions.keys()]).toEqual(['s2:lane:0'])
      expect([...road.laneArrows.values()]).toEqual([makeArrow('s2:lane:1','n2')])
      const after = state()
      await stack.undo(session)
      expect(state()).toEqual(before)
      await stack.redo(session)
      expect(state()).toEqual(after)
    })

    it('restores segment, lanes and lane rules on undo', () => {
      const { road, rules } = seedNetwork()
      rules.setLaneRestriction(makeRestriction('s1:lane:0', 50))

      const command = new DeleteSegmentCommand('s1')
      command.execute()

      expect(road.getSegment('s1')).toBeUndefined()
      expect(road.getLanesBySegment('s1')).toHaveLength(0)
      expect(road.getNode('n1')).toBeUndefined()
      expect(rules.laneRestrictions.has('s1:lane:0')).toBe(false)

      command.undo()

      expect(road.getSegment('s1')?.id).toBe('s1')
      expect(road.getLanesBySegment('s1')).toHaveLength(2)
      expect(road.getNode('n1')?.connectedSegmentIds).toEqual(['s1'])
      expect(rules.laneRestrictions.get('s1:lane:0')?.speedLimit).toBe(50)
    })
  })

  describe('UpgradeSegmentCommand', () => {
    it('Q01 shares unrelated rules across upgrades and undo without changing the old snapshot', async () => {
      const { road, rules } = seedNetwork(DEFAULT_PROFILE)
      road.addNode(makeNode('n3', 200))
      road.addSegment({ ...makeSegment('s2', 'n2', 'n3'), centerLine: [{x:100,y:0}, {x:200,y:0}] })
      const lane = 's2:lane:1'
      rules.setLaneRestriction(makeRestriction(lane, 35))
      rules.addLaneConnector(makeConnector('turn', lane, 's2:lane:0'))
      rules.addTrafficLight({
        id: 'signal', nodeId: 'n2', strategy: 'FIXED', currentStepIndex: 0, timeInCurrentStep: 0,
        sensors: [], steps: [{ id: 'go', greenLanes: [lane], minGreenTime: 10, maxGreenTime: 10,
          yellowTime: 2, allRedTime: 1, sensorBindings: [] }],
      })
      const before = rules.captureSegmentRules()
      const snapshot = JSON.stringify(before)
      const stack = new HistoryStack()
      const session = stack.startSession()
      await stack.execute(new UpgradeSegmentCommand('s1', BUILT_IN_PROFILES[1]), session)
      expect(rules.laneRestrictions.get(lane)).toBe(before.laneRestrictions[0])
      expect(rules.laneConnectors.get('turn')).toBe(before.laneConnectors[0])
      expect(rules.trafficLights.get('signal')).toBe(before.trafficLights[0])
      await stack.undo(session)
      expect(JSON.stringify(rules.captureSegmentRules())).toBe(snapshot)
    })

    it('D33 restores lane and arrow order across upgrade, downgrade and replay', async () => {
      const { road } = seedNetwork(DEFAULT_PROFILE)
      road.addNode(makeNode('n3', 200))
      road.addSegment(makeSegment('s2', 'n2', 'n3'))
      road.setLaneArrow(makeArrow('s1:lane:0', 'n2'))
      road.setLaneArrow(makeArrow('s2:lane:0', 'n3'))
      // 旧文件可交错存储不同路段，车道编号与数组位置相互独立。
      const data = road.serialize()
      const [a,b,c,d] = data.lanes
      road.deserialize({ ...data, lanes: [b, c, a, d] })
      const snapshot = () => {
        const { lanes, laneArrows } = road.serialize()
        return { lanes, laneArrows }
      }
      const initial = snapshot()
      const stack = new HistoryStack()
      const session = stack.startSession()
      await stack.execute(new UpgradeSegmentCommand('s1', BUILT_IN_PROFILES[1]), session)
      const wide = snapshot()
      await stack.execute(new UpgradeSegmentCommand('s1', DEFAULT_PROFILE), session)
      const narrow = snapshot()
      await stack.undo(session)
      expect(snapshot()).toEqual(wide)
      await stack.undo(session)
      expect(snapshot()).toEqual(initial)
      await stack.redo(session)
      expect(snapshot()).toEqual(wide)
      await stack.redo(session)
      expect(snapshot()).toEqual(narrow)
    })

    it('R05b keeps limits on cars in both directions across a bus arterial upgrade', async () => {
      const { road, rules } = seedNetwork()
      rules.setLaneRestriction(makeRestriction('s1:lane:0', 30))
      rules.setLaneRestriction(makeRestriction('s1:lane:1', 45))
      const stack = new HistoryStack()
      const session = stack.startSession()
      await stack.execute(new UpgradeSegmentCommand('s1', BUILT_IN_PROFILES[1]), session)
      expect(road.getLanesBySegment('s1').map(l => rules.laneRestrictions.get(l.id)?.speedLimit))
        .toEqual([undefined, 30, 45, undefined])
    })

    it('R05b rejects removal of a connected bus lane even if its index survives', async () => {
      const { road, rules } = seedNetwork(BUILT_IN_PROFILES[1])
      road.addNode(makeNode('n3', 200))
      road.addSegment(makeSegment('s2', 'n2', 'n3'))
      rules.addLaneConnector(makeConnector('c', 's1:lane:0', 's2:lane:0'))
      const stack = new HistoryStack()
      const session = stack.startSession()
      const version = road.topologyVersion
      await expect(stack.execute(new UpgradeSegmentCommand('s1', DEFAULT_PROFILE), session))
        .rejects.toThrow(/#1.*连接器/)
      expect(road.topologyVersion).toBe(version)
      expect(stack.canUndo()).toBe(false)
    })

    it('R05b remaps arrows, signals, sensors and either connector endpoint without losing IDs', async () => {
      const { road, rules } = seedNetwork()
      road.addNode(makeNode('n3', 200))
      road.addSegment({ ...makeSegment('s2', 'n2', 'n3'), centerLine: [{x:100,y:0}, {x:200,y:0}] })
      const laneId = 's1:lane:0'
      rules.addLaneConnector(makeConnector('out', laneId, 's2:lane:0'))
      rules.addLaneConnector(makeConnector('in', 's2:lane:1', 's1:lane:1'))
      road.setLaneArrow(makeArrow(laneId, 'n2'))
      rules.addTurnRestriction({nodeId:'n2', fromSegmentId:'s1', toSegmentId:'s2', restriction:'NO_LEFT'})
      rules.addTrafficLight({
        id: 'tl', nodeId: 'n2', strategy: 'ACTUATED', currentStepIndex: 0, timeInCurrentStep: 0,
        sensors: [{ id: 'det', laneId, detectionZoneLength: 5 }],
        steps: [{ id: 'go', greenLanes: [laneId, 's2:lane:1'], minGreenTime: 10, maxGreenTime: 20,
          yellowTime: 2, allRedTime: 1, sensorBindings: [{ sensorId: 'det', extensionSeconds: 5 }] }],
      })
      const before = rules.serialize()
      const stack = new HistoryStack()
      const session = stack.startSession()
      await stack.execute(new UpgradeSegmentCommand('s1', BUILT_IN_PROFILES[1]), session)
      const after = rules.serialize()
      expect(road.laneArrows.get('n2:s1:lane:1')).toEqual(makeArrow('s1:lane:1', 'n2'))
      expect(rules.laneConnectors.get('out')).toMatchObject({fromLaneId:'s1:lane:1', fromAnchor:{x:50,y:2.5}})
      expect(rules.laneConnectors.get('in')).toMatchObject({toLaneId:'s1:lane:2', toAnchor:{x:50,y:-2.5}})
      const light = rules.trafficLights.get('tl')!
      expect(light.steps[0].greenLanes).toEqual(['s1:lane:1', 's2:lane:1'])
      expect(light.sensors[0].laneId).toBe('s1:lane:1')
      expect(after.ruleSets[0].turnRestrictions).toEqual(before.ruleSets[0].turnRestrictions)
      await stack.execute(new UpgradeSegmentCommand('s1', DEFAULT_PROFILE), session)
      expect(rules.laneConnectors.get('in')?.toLaneId).toBe('s1:lane:1')
      expect(rules.laneConnectors.get('out')?.fromLaneId).toBe(laneId)
      await stack.undo(session)
      expect(rules.serialize()).toEqual(after)
      await stack.undo(session)
      expect(rules.serialize()).toEqual(before)
      await stack.redo(session)
      expect(rules.serialize()).toEqual(after)
    })

    it('R05b guards signal-only lanes and preserves an existing redo branch', async () => {
      const { road, rules } = seedNetwork(BUILT_IN_PROFILES[1])
      rules.addTrafficLight({
        id:'tl', nodeId:'n1', strategy:'ACTUATED', currentStepIndex:0, timeInCurrentStep:0,
        sensors:[{id:'det', laneId:'s1:lane:3', detectionZoneLength:5}],
        steps:[{id:'go', greenLanes:['s1:lane:3'], minGreenTime:10, maxGreenTime:20,
          yellowTime:2, allRedTime:1, sensorBindings:[]}],
      })
      const stack = new HistoryStack()
      const session = stack.startSession()
      await stack.execute(new SetLaneRestrictionCommand(makeRestriction('s1:lane:1')), session)
      await stack.undo(session)
      const before = road.serialize()
      const lights = rules.serialize()
      await expect(stack.execute(new SetCrossSectionCommand('s1', DEFAULT_PROFILE), session))
        .rejects.toThrow(/#4.*绿灯相位.*传感器/)
      expect(road.serialize()).toEqual(before)
      expect(rules.serialize()).toEqual(lights)
      await stack.redo(session)
      expect(rules.laneRestrictions.has('s1:lane:1')).toBe(true)
    })

    it('R05b respects explicit deletions among identical lanes in the editor', () => {
      const base = makeProfile(3)
      const { rules } = seedNetwork(base)
      rules.setLaneRestriction(makeRestriction('s1:lane:1'))
      const reduced = { ...makeProfile(2), lanes: [base.lanes[0], base.lanes[2]] }
      expect(() => new SetCrossSectionCommand('s1', reduced, undefined, true).execute()).toThrow(/#2.*车道限制/)
    })

    it('applies the new profile and restores the old lanes on undo', () => {
      const { road } = seedNetwork()

      const command = new UpgradeSegmentCommand('s1', makeProfile(3))
      command.execute()

      expect(road.getSegment('s1')?.profile.id).toBe('test-3lane')
      expect(road.getLanesBySegment('s1')).toHaveLength(3)

      command.undo()

      expect(road.getSegment('s1')?.profile.id).toBe('test-2lane')
      expect(road.getLanesBySegment('s1')).toHaveLength(2)
    })

    it('blocks the upgrade when removed lanes still carry rules', async () => {
      const { road, rules } = seedNetwork()
      rules.setLaneRestriction(makeRestriction('s1:lane:1'))

      const stack = new HistoryStack()
      const sessionId = stack.startSession()
      const command = new UpgradeSegmentCommand('s1', makeProfile(1))

      await expect(stack.execute(command, sessionId)).rejects.toThrow('断面降级被阻止')
      expect(command.conflictMessage).toContain('断面降级被阻止')
      expect(stack.canUndo()).toBe(false)
      expect(road.getSegment('s1')?.profile.id).toBe('test-2lane')
      expect(road.getLanesBySegment('s1')).toHaveLength(2)
      expect(rules.laneRestrictions.has('s1:lane:1')).toBe(true)
    })
  })

  describe('MoveNodeCommand', () => {
    it('U48 按里程带动切分点两侧不等距采样，远端、车道交规和历史保持一致', async () => {
      const {road,rules} = seedNetwork(rampProfile(1))
      const line = [0,10,39.99,41,70,100].map(x=>({x,y:0}))
      road.updateSegment('s1',{centerLine:line})
      rules.setLaneRestriction(makeRestriction('s1:lane:0',35))
      const stack = new HistoryStack(), session = stack.startSession()
      let id = 0
      await stack.execute(new InsertRoadNodeCommand('s1',{x:40,y:0},'mid',()=>String(++id)),session)
      const split = road.serialize(), restrictions = rules.captureSegmentRules()
      const move = new MoveNodeCommand('mid',{x:40,y:0,z:0},{x:40,y:12,z:1})
      const preview = move.plan()
      expect(road.serialize()).toEqual(split)
      await stack.execute(move,session)
      const left = road.getSegment('1')!, right = road.getSegment('2')!
      expect(left.centerLine).toEqual(preview.segments.get('1')!.centerLine)
      expect(right.centerLine).toEqual(preview.segments.get('2')!.centerLine)
      expect(left.centerLine[0]).toEqual(line[0])
      expect(right.centerLine.at(-1)).toEqual(line.at(-1))
      expect(left.centerLine[1].y).toBeCloseTo(1.875)
      expect(left.centerLine.at(-2)!.y).toBeCloseTo(12,5)
      expect(right.centerLine[1].y).toBeGreaterThan(11.98)
      expect(right.centerLine[2].y).toBeCloseTo(6)
      expect(left.elevation.endZ).toBe(1)
      expect(right.elevation.startZ).toBe(1)
      expect(rules.captureSegmentRules()).toEqual(restrictions)
      const after = road.serialize()
      await stack.undo(session)
      expect(road.serialize()).toEqual({...split, version:road.topologyVersion})
      await stack.redo(session)
      expect(road.serialize()).toEqual({...after, version:road.topologyVersion})
      expect(rules.captureSegmentRules()).toEqual(restrictions)
    })

    it('G03 moves the entire junction, replays the far boundary and preserves lane identities', async () => {
      const { road, rules } = seedNetwork()
      road.addNode(makeNode('n3', 100, 100))
      road.addSegment({ ...makeSegment('s2', 'n2', 'n3'), centerLine: [{x:100,y:0},{x:100,y:100}] })
      road.addNode(makeNode('n4', 200, 100))
      road.addSegment({ ...makeSegment('s3', 'n3', 'n4'), centerLine: [{x:100,y:100},{x:200,y:100}] })
      rules.setLaneRestriction(makeRestriction('s2:lane:0'))
      rules.addLaneConnector(makeConnector('link','s1:lane:0','s2:lane:0'))
      const origin = { x:100, y:0, z:0 }
      const history = new HistoryStack()
      const session = history.startSession()
      for (const id of ['n2','n3']) new AdjustNodeCommand(id, { kind:'radius', radius:1 }).execute()
      const before = road.serialize()
      const previousRules = rules.captureSegmentRules()
      const cmd = new MoveNodeCommand('n2', origin, { x:105, y:5, z:2 })
      cmd.plan()
      expect(road.serialize()).toEqual(before)
      await history.execute(cmd, session)
      expect(road.getSegment('s2')?.elevation.startZ).toBe(2)
      expect(road.getSegment('s1')?.elevation.endZ).toBe(2)
      expect(road.getNode('n2')?.tangentHandles?.[2].elevation).toBe(2)
      expect(road.getNode('n3')?.polygonVertices).not.toEqual(before.nodes.find(n => n.id==='n3')?.polygonVertices)
      await history.execute(new SetCrossSectionCommand('s2', makeProfile(4)), session)
      expect(road.getNode('n2')?.tangentHandles?.[2].length).toBe(1)
      const after = road.serialize()
      await history.undo(session)
      await history.undo(session)
      expect(road.serialize().nodes).toEqual(before.nodes)
      expect(road.serialize().segments).toEqual(before.segments)
      expect(rules.captureSegmentRules()).toEqual(previousRules)
      await history.redo(session)
      await history.redo(session)
      expect(road.serialize().nodes).toEqual(after.nodes)
    })

    it('G03 rejects short roads, excessive grades, new crossings and flipped corners without history', async () => {
      const { road } = seedNetwork()
      road.addNode(makeNode('a',50,20))
      road.addNode(makeNode('b',50,60))
      road.addSegment({ ...makeSegment('s2','a','b'), centerLine:[{x:50,y:20},{x:50,y:60}], length:40 })
      const history = new HistoryStack()
      const session = history.startSession()
      const before = road.serialize()
      for (const to of [{x:99,y:0,z:0},{x:0,y:0,z:10},{x:0,y:90,z:0}]) {
        await expect(history.execute(new MoveNodeCommand('n1',{x:0,y:0,z:0},to),session)).rejects.toThrow()
        expect(road.serialize()).toEqual(before)
      }
      road.addNode(makeNode('n3',100,100))
      road.addSegment({ ...makeSegment('s3','n2','n3'), centerLine:[{x:100,y:0},{x:100,y:100}] })
      const version = road.topologyVersion
      await expect(history.execute(new AdjustNodeCommand('n2', { kind:'vertex', index:2, point:{x:100,y:0} }),session)).rejects.toThrow(/翻面/)
      expect(road.topologyVersion).toBe(version)
      expect(history.canUndo()).toBe(false)
    })

    it('G03 preserves interior freehand samples and undoes the exact mesh cache', () => {
      const {road} = seedNetwork()
      const s = road.getSegment('s1')!
      const centerLine = [{x:0,y:0},{x:50,y:12},{x:100,y:0}]
      const meshData = triangulateRibbon(roadSections(centerLine,s.elevation),5)
      road.updateSegment('s1',{centerLine,meshData})
      const cmd = new MoveNodeCommand('n1',{x:0,y:0,z:0},{x:10,y:10,z:0})
      cmd.execute()
      expect(road.getSegment('s1')?.centerLine).toEqual([{x:10,y:10},...centerLine.slice(1)])
      expect(road.getSegment('s1')?.meshData).toBeUndefined()
      cmd.undo()
      expect(road.getSegment('s1')?.meshData).toEqual(meshData)
    })

    it('moves the node and restores the previous position', () => {
      const { road } = seedNetwork()
      const from = { x: 0, y: 0, z: 0 }
      const to = { x: 25, y: -10, z: 2 }
      const command = new MoveNodeCommand('n1', from, to)

      command.execute()
      expect(road.getNode('n1')?.position).toMatchObject({ x: 25, y: -10 })

      command.undo()
      expect(road.getNode('n1')?.position).toMatchObject({ x: 0, y: 0 })
    })
  })

  describe('BatchDeleteCommand', () => {
    it('R06 counts overlapping targets and a shared connector once and preserves unrelated nodes', () => {
      const { road, rules } = seedNetwork()
      road.addNode(makeNode('n3', 200))
      road.addNode(makeNode('isolated', 400))
      road.addSegment(makeSegment('s2', 'n2', 'n3'))
      rules.addLaneConnector(makeConnector('link', 's1:lane:0', 's2:lane:0'))
      const before = road.serialize()
      const command = new BatchDeleteCommand(['s1', 's1'], ['n2', 'n2'])
      expect(command.preview()).toMatchObject({segments:2, connected:1, nodes:3, lanes:4, connectors:1})
      expect(road.serialize()).toEqual(before)
      command.execute()
      expect([...road.nodes.keys()]).toEqual(['isolated'])
      expect(rules.laneConnectors.size).toBe(0)
      command.undo()
      expect(road.serialize()).toEqual({...before, version:before.version + 2})
      expect([...rules.laneConnectors.keys()]).toEqual(['link'])
    })

    it('R06 prevents a stale confirmation from removing newly added rules or OD', async () => {
      const { road, rules } = seedNetwork()
      const stack = new HistoryStack()
      const session = stack.startSession()
      const command = new DeleteSegmentCommand('s1')
      command.preview()
      rules.setLaneRestriction(makeRestriction('s1:lane:0'))
      await expect(stack.execute(command, session)).rejects.toThrow(/重新确认/)
      expect(command.preview().restrictions).toBe(1)
      const sim = useSimulationStore()
      sim.setODMatrix({pairs:[{fromNodeId:'n1', toNodeId:'n2', volumePerHour:60}]})
      await expect(stack.execute(command, session)).rejects.toThrow(/重新确认/)
      expect(road.segments.has('s1')).toBe(true)
      expect(sim.odMatrix.pairs).toHaveLength(1)
      expect(rules.laneRestrictions.size).toBe(1)
      expect(stack.canUndo()).toBe(false)
    })

    it('R06 drops empty phases, tracks the active phase by ID and resets exhausted control', () => {
      const { road, rules } = seedNetwork()
      road.addNode(makeNode('n3', 200))
      road.addNode(makeNode('n4', 300))
      road.addSegment(makeSegment('s2', 'n2', 'n3'))
      road.addSegment(makeSegment('s3', 'n2', 'n4'))
      road.updateNode('n2', {controlMode:'TRAFFIC_LIGHT'})
      rules.addTrafficLight({
        id:'light', nodeId:'n2', strategy:'FIXED', sensors:[], currentStepIndex:1, timeInCurrentStep:3,
        steps:['s1:lane:0','s2:lane:1'].map(id => ({
          id, greenLanes:[id], minGreenTime:10, maxGreenTime:20, yellowTime:2, allRedTime:1, sensorBindings:[],
        })),
      })
      const first = new DeleteSegmentCommand('s1')
      first.execute()
      expect(rules.trafficLights.get('light')).toMatchObject({
        currentStepIndex:0, timeInCurrentStep:3, steps:[{greenLanes:['s2:lane:1']}],
      })
      const second = new DeleteSegmentCommand('s2')
      expect(second.preview().lights).toBe(1)
      second.execute()
      expect(rules.trafficLights.size).toBe(0)
      expect(road.getNode('n2')?.controlMode).toBe('NONE')
      second.undo()
      first.undo()
      expect(road.getNode('n2')?.controlMode).toBe('TRAFFIC_LIGHT')
      expect(rules.trafficLights.get('light')?.currentStepIndex).toBe(1)
      expect(rules.trafficLights.get('light')?.steps).toHaveLength(2)
    })

    it('R06 rejects a node with an unrelated incident segment instead of deleting that road', () => {
      const { road } = seedNetwork()
      road.addNode({ ...makeNode('corrupt', 300), connectedSegmentIds:['s1'] })
      const before = road.serialize()
      expect(() => new BatchDeleteCommand([], ['corrupt']).execute()).toThrow(/连接/)
      expect(road.serialize()).toEqual(before)
    })

    it('R06 rejects a stale batch as a whole and preserves redo', async () => {
      const { road } = seedNetwork()
      const stack = new HistoryStack()
      const session = stack.startSession()
      await stack.execute(new DeleteSegmentCommand('s1'), session)
      await stack.undo(session)
      const original = road.serialize()
      await expect(stack.execute(new BatchDeleteCommand(['s1','gone']), session)).rejects.toThrow(/不存在/)
      expect(road.serialize()).toEqual(original)
      expect(stack.canRedo()).toBe(true)
    })

    it('deletes every segment and restores all of them on undo', () => {
      const road = useRoadNetworkStore()
      road.addNode(makeNode('n1', 0))
      road.addNode(makeNode('n2', 100))
      road.addNode(makeNode('n3', 200))
      road.addSegment(makeSegment('s1', 'n1', 'n2'))
      road.addSegment(makeSegment('s2', 'n2', 'n3'))

      const command = new BatchDeleteCommand(['s1', 's2'])
      command.execute()

      expect(road.segments.size).toBe(0)
      expect(road.getNode('n2')).toBeUndefined()

      command.undo()

      expect(road.segments.size).toBe(2)
      expect(road.getLanesBySegment('s1')).toHaveLength(2)
      expect(road.getLanesBySegment('s2')).toHaveLength(2)
      expect(road.getNode('n2')?.connectedSegmentIds).toEqual(['s1', 's2'])
    })
  })

  describe('SetLaneRestrictionCommand', () => {
    it('removes a newly created restriction on undo', () => {
      const { rules } = seedNetwork()
      const command = new SetLaneRestrictionCommand(makeRestriction('s1:lane:0'))

      command.execute()
      expect(rules.laneRestrictions.get('s1:lane:0')?.speedLimit).toBe(40)

      command.undo()
      expect(rules.laneRestrictions.has('s1:lane:0')).toBe(false)
    })

    it('restores the previous restriction when overwritten', () => {
      const { rules } = seedNetwork()
      rules.setLaneRestriction(makeRestriction('s1:lane:0', 30))

      const command = new SetLaneRestrictionCommand(makeRestriction('s1:lane:0', 60))
      command.execute()
      expect(rules.laneRestrictions.get('s1:lane:0')?.speedLimit).toBe(60)

      command.undo()
      expect(rules.laneRestrictions.get('s1:lane:0')?.speedLimit).toBe(30)
    })
  })

  it('T01 groups opposite U-turns at their directed ends and only bans the specified end', () => {
    const { road, rules } = seedNetwork()
    road.addNode(makeNode('n0', -100))
    road.addNode(makeNode('n3', 200))
    road.addSegment(makeSegment('west', 'n0', 'n1'))
    road.addSegment(makeSegment('east', 'n2', 'n3'))
    const forward = 's1:lane:0', reverse = 's1:lane:1'
    rules.addLaneConnector(makeConnector('end', forward, reverse))
    rules.addLaneConnector(makeConnector('start', reverse, forward))
    rules.addTurnRestriction({ nodeId: 'n2', fromSegmentId: 's1', toSegmentId: 's1', restriction: 'NO_UTURN' })
    const sets = rules.serialize().ruleSets
    expect(sets.find(s => s.nodeId === 'n2')?.laneConnectors.map(c => c.id)).toEqual(['end'])
    expect(sets.find(s => s.nodeId === 'n1')?.laneConnectors.map(c => c.id)).toEqual(['start'])
    expect([...rules.movements.allowed]).toEqual(['start'])
    expect(rules.movements.arrows).toEqual([{
      laneId: reverse, nodeId: 'n1', isManualOverride: false, allowedDirections: ['U_TURN'],
    }])
    rules.removeLaneConnector('start')
    expect(rules.movements.arrows).toEqual([])
  })

  it('T01 rejects reversed and ambiguous legacy links and ignores stale automatic arrows', () => {
    const profile = makeProfile(2)
    for (const l of profile.lanes) l.direction = 'BOTH'
    const { road, rules } = seedNetwork(profile)
    road.addNode(makeNode('n3', 200))
    road.addSegment(makeSegment('east', 'n2', 'n3'))
    const source = 's1:lane:0'
    rules.addLaneConnector(makeConnector('ambiguous', source, 's1:lane:1'))
    rules.addLaneConnector(makeConnector('reversed', source, 'east:lane:1'))
    rules.addLaneConnector(makeConnector('valid', source, 'east:lane:0'))
    expect([...rules.movements.invalid]).toEqual(['ambiguous', 'reversed'])
    for (const arrow of [
      { ...makeArrow(source, 'n2'), allowedDirections: ['LEFT' as const], isManualOverride: false },
      { ...makeArrow(source, 'n2'), allowedDirections: [] },
    ]) {
      road.setLaneArrow(arrow)
      expect(rules.movements.junctions.get('n2')?.incoming.get(source)).toMatchObject({
        manual: false, directions: ['STRAIGHT'], exits: ['east:lane:0'],
      })
    }
  })

  it('T01 classifies a curve by its junction tangent even with duplicate endpoint samples', () => {
    const { road, rules } = seedNetwork()
    road.addNode(makeNode('end', 200))
    const curve = makeSegment('curve', 'n2', 'end')
    curve.centerLine = [{x:100,y:0}, {x:100,y:0}, {x:100,y:-20}, {x:200,y:0}]
    road.addSegment(curve)
    rules.addLaneConnector(makeConnector('left', 's1:lane:0', 'curve:lane:0'))
    expect(rules.movements.arrows[0].allowedDirections).toEqual(['LEFT'])
    rules.addTurnRestriction({ nodeId: 'n2', fromSegmentId: 's1', toSegmentId: 'curve', restriction: 'NO_LEFT' })
    expect(rules.movements.arrows).toEqual([])
    expect(rules.movements.junctions.get('n2')?.incoming.get('s1:lane:0')?.exits).toEqual([])
  })

  it('T01 clears a turn ban and restores it on undo', () => {
    const rules = useTrafficRuleStore()
    const pair = { nodeId: 'j', fromSegmentId: 'a', toSegmentId: 'b' }
    rules.addTurnRestriction({ ...pair, restriction: 'NO_LEFT' })
    const clear = new SetTurnRestrictionCommand({ ...pair, restriction: 'NONE' })
    clear.execute()
    expect(rules.turnRestrictions.size).toBe(0)
    clear.undo()
    expect([...rules.turnRestrictions.values()]).toEqual([{ ...pair, restriction: 'NO_LEFT' }])
    clear.execute()
    expect(rules.turnRestrictions.size).toBe(0)
  })

  describe('SetLaneArrowCommand', () => {
    it('adds the arrow and removes it on undo', () => {
      const { road } = seedNetwork()
      const command = new SetLaneArrowCommand(makeArrow('s1:lane:0', 'n2'))

      command.execute()
      expect(road.laneArrows.has('n2:s1:lane:0')).toBe(true)

      command.undo()
      expect(road.laneArrows.has('n2:s1:lane:0')).toBe(false)
    })
  })

  describe('SetLaneConnectorCommand', () => {
    it('adds the connector and removes it on undo', () => {
      const { rules } = seedNetwork()
      const command = new SetLaneConnectorCommand(makeConnector('c1', 'a:lane:0', 'b:lane:0'))

      command.execute()
      expect(rules.laneConnectors.size).toBe(1)

      command.undo()
      expect(rules.laneConnectors.size).toBe(0)
    })

    it('does not duplicate a connector with the same lane pair', () => {
      const { rules } = seedNetwork()
      rules.addLaneConnector(makeConnector('c1', 'a:lane:0', 'b:lane:0'))

      const command = new SetLaneConnectorCommand(makeConnector('c2', 'a:lane:0', 'b:lane:0'))
      command.execute()
      expect(rules.laneConnectors.size).toBe(1)
      expect(rules.laneConnectors.get('c1')).toBeDefined()
      expect(rules.laneConnectors.has('c2')).toBe(false)

      command.undo()
      expect(rules.laneConnectors.size).toBe(1)
      expect(rules.laneConnectors.get('c1')).toBeDefined()
    })
  })

  describe('SetCrosswalkCommand', () => {
    function makeCrosswalk(isActive: boolean): Crosswalk {
      return { id: 'cw-n2-NORTH', nodeId: 'n2', position: 'NORTH', isActive }
    }

    it('adds an active crosswalk and removes it on undo', () => {
      const { rules } = seedNetwork()
      const command = new SetCrosswalkCommand(makeCrosswalk(true))

      command.execute()
      expect(rules.crosswalks.has('cw-n2-NORTH')).toBe(true)

      command.undo()
      expect(rules.crosswalks.has('cw-n2-NORTH')).toBe(false)
    })

    it('removes a deactivated crosswalk and restores it on undo', () => {
      const { rules } = seedNetwork()
      rules.addCrosswalk(makeCrosswalk(true))

      const command = new SetCrosswalkCommand(makeCrosswalk(false))
      command.execute()
      expect(rules.crosswalks.has('cw-n2-NORTH')).toBe(false)

      command.undo()
      expect(rules.crosswalks.get('cw-n2-NORTH')?.isActive).toBe(true)
    })
  })

  describe('SetNodeControlModeCommand', () => {
    it('T03 refuses a second light at the same node without changing selection', () => {
      const { rules } = seedNetwork()
      new SetNodeControlModeCommand('n2', 'TRAFFIC_LIGHT').execute()
      const first = rules.trafficLights.get(rules.selectedLightId!)!
      const duplicate = new AddTrafficLightCommand({ ...first, id: 'second' })
      expect(() => duplicate.execute()).toThrow('此节点已有信号灯')
      duplicate.undo()
      expect([...rules.trafficLights.keys()]).toEqual([first.id])
      expect(rules.selectedLightId).toBe(first.id)
    })

    it('T03 keeps the active step after deletion, resets a removed phase and restores on undo', () => {
      const { rules } = seedNetwork()
      new SetNodeControlModeCommand('n2', 'TRAFFIC_LIGHT').execute()
      const id = rules.selectedLightId!
      const light = () => rules.trafficLights.get(id)!
      const steps = ['a','b'].map(id => ({ ...light().steps[0], id }))
      rules.updateTrafficLight(id, { steps, currentStepIndex: 1, timeInCurrentStep: 8 })
      for (const removed of ['a','b']) {
        const command = new RemoveSignalStepCommand(id, removed)
        command.execute()
        expect(light()).toMatchObject({ currentStepIndex: 0, timeInCurrentStep: removed === 'a' ? 8 : 0 })
        expect(() => new RemoveSignalStepCommand(id, light().steps[0].id).execute()).toThrow('至少保留')
        command.undo()
        expect(light()).toMatchObject({ steps, currentStepIndex: 1, timeInCurrentStep: 8 })
      }
    })

    it('creates a default traffic light and removes it on undo', () => {
      const { road, rules } = seedNetwork()
      const command = new SetNodeControlModeCommand('n2', 'TRAFFIC_LIGHT')

      command.execute()
      expect(road.getNode('n2')?.controlMode).toBe('TRAFFIC_LIGHT')
      expect(rules.trafficLights.size).toBe(1)
      expect(rules.selectedLightId).toMatch(/^light:n2:/)

      command.undo()
      expect(road.getNode('n2')?.controlMode).toBe('NONE')
      expect(rules.trafficLights.size).toBe(0)
      expect(rules.selectedLightId).toBeNull()
    })

    it('removes the existing traffic light when switching back and restores it on undo', () => {
      const { road, rules } = seedNetwork()
      const create = new SetNodeControlModeCommand('n2', 'TRAFFIC_LIGHT')
      create.execute()
      const lightId = rules.selectedLightId
      expect(lightId).not.toBeNull()

      const clear = new SetNodeControlModeCommand('n2', 'NONE')
      clear.execute()
      expect(road.getNode('n2')?.controlMode).toBe('NONE')
      expect(rules.trafficLights.size).toBe(0)

      clear.undo()
      expect(road.getNode('n2')?.controlMode).toBe('TRAFFIC_LIGHT')
      expect(rules.trafficLights.size).toBe(1)
      expect(rules.trafficLights.has(lightId as string)).toBe(true)
    })
  })

  describe('HistoryStack integration', () => {
    it('supports undo and redo of a drawn segment', async () => {
      const road = useRoadNetworkStore()
      const stack = new HistoryStack()
      const sessionId = stack.startSession()
      const command = new DrawRoadCommand(
        makeSegment('s1', 'n1', 'n2'),
        makeNode('n1', 0),
        makeNode('n2', 100),
        true,
        true,
      )

      await stack.execute(command, sessionId)
      expect(road.segments.size).toBe(1)

      await stack.undo(sessionId)
      expect(road.segments.size).toBe(0)

      await stack.redo(sessionId)
      expect(road.segments.size).toBe(1)
      expect(road.getLanesBySegment('s1')).toHaveLength(2)
    })
  })
})

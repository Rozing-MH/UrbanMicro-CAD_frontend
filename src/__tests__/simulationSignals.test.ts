import { connectorGuide, trackHeading } from '@/services/connectorGuide'
import { SignalClock } from '@/services/simulationSignals'
import type { DirectedLane } from '@/services/simulationRoutes'
import type { SimVehicle } from '@/types/simulation'
import type { TrafficLightController } from '@/types/traffic-rule'
import type { RoadNode } from '@/types/road-network'

function fixture() {
  const plan: TrafficLightController = {
    id:'light',nodeId:'b',strategy:'FIXED',currentStepIndex:0,timeInCurrentStep:0,sensors:[],
    steps:['west','south'].map(id=>({id,greenLanes:[id],minGreenTime:5,maxGreenTime:5,
      yellowTime:2,allRedTime:1,sensorBindings:[]})),
  }
  const lanes = new Map(['west','south'].map(id=>[id,{
    id,physicalId:id,bufferIndex:0,reverse:false,length:100,width:3.5,startNodeId:'a',endNodeId:'b',
    leftLaneId:null,rightLaneId:null,exits:new Map(),startCut:0,endCut:9,stopOffset:10,
  } satisfies DirectedLane]))
  const cars = new Map<string,SimVehicle>()
  function car(id: string, currentLaneId: string, progress: number) {
    const value: SimVehicle = {
      id,currentLaneId,progress,currentSpeed:10,type:'CAR',lateralOffset:0,plannedRoute:[],currentRouteIndex:0,
      targetLaneId:null,laneChangeState:'NONE',laneChangeProgress:0,totalDistanceTraveled:0,spawnTime:0,
    }
    cars.set(id,value)
    return value
  }
  return {plan,lanes,cars,car}
}

describe('S03 phase boundaries',()=>{
  it('locks yellow decisions to the departing green lane and the vehicles present at onset',()=>{
    const {plan,lanes,cars,car} = fixture()
    const clock = new SignalClock(plan)
    const near = car('through','west',.8)
    const far = car('brake','west',.5)
    const red = car('red','south',.86)
    const west = lanes.get('west')!, south = lanes.get('south')!
    clock.advance(5,cars,lanes,2)
    near.currentSpeed = 1
    far.progress = .84
    expect(clock.mustStop(west,near)).toBe(false)
    expect(clock.mustStop(west,far)).toBe(true)
    expect(clock.mustStop(south,red)).toBe(true)
    expect(clock.mustStop(west,car('late','west',.88))).toBe(true)
    clock.advance(2,cars,lanes,2)
    expect(clock.mustStop(west,near)).toBe(true)
    near.progress = .91
    expect(clock.mustStop(west,near)).toBe(false)
    clock.advance(1,cars,lanes,2)
    expect(clock.mustStop(south,red)).toBe(false)
    clock.reset()
    expect(clock.snapshot()).toMatchObject({phase:'GREEN',elapsed:0,stepIndex:0})
  })

  it('U06 follows the planned turn on a shared lane, including yellow clearance',()=>{
    const {plan,lanes,cars,car} = fixture()
    plan.steps[0].movement = 'THROUGH'
    plan.steps[1].movement = 'LEFT'
    plan.steps[1].greenLanes = ['west']
    const clock = new SignalClock(plan)
    const lane: DirectedLane = lanes.get('west')!
    lane.leftExits = new Set(['left'])
    const straight = car('a','west',.85), left = car('b','west',.85)
    straight.plannedRoute = [{laneId:'west'},{laneId:'straight'}]
    left.plannedRoute = [{laneId:'west'},{laneId:'left'}]
    const stopped = () => [clock.mustStop(lane,straight),clock.mustStop(lane,left)]
    expect(stopped()).toEqual([false,true])
    clock.advance(5,cars,lanes,2)
    expect(stopped()).toEqual([false,true])
    clock.advance(2,cars,lanes,2)
    expect(stopped()).toEqual([true,true])
    clock.advance(1,cars,lanes,2)
    expect(stopped()).toEqual([true,false])
  })

  it('U14 圆饼红灯仅允许无冲突右转，全红停车，绿灯仍按原方向放行',()=>{
    const {plan,lanes,cars,car} = fixture()
    const clock = new SignalClock(plan)
    const lane:DirectedLane=lanes.get('south')!
    lane.rightExits = new Set(['right'])
    lane.exits.set('right',{id:'r',fromLaneId:'south',toLaneId:'right',fromAnchor:{x:0,y:0},toAnchor:{x:1,y:1}})
    const turn=car('r','south',.85), straight=car('s','south',.85)
    turn.plannedRoute=[{laneId:'south'},{laneId:'right'}]
    straight.plannedRoute=[{laneId:'south'},{laneId:'straight'}]
    const decisions=()=>[clock.mustStop(lane,turn),clock.mustStop(lane,straight)]
    expect(decisions()).toEqual([false,true])
    expect(clock.mustStop(lane,turn,new Set(['r']))).toBe(true)
    lane.rightExits.clear()
    expect(decisions()).toEqual([true,true])
    lane.rightExits.add('right')
    clock.advance(5,cars,lanes,2)
    clock.advance(2,cars,lanes,2)
    expect(decisions()).toEqual([true,true])
    clock.advance(1,cars,lanes,2)
    expect(decisions()).toEqual([false,false])
    expect(clock.mustStop(lane,turn,new Set(['r']))).toBe(false)
    turn.progress=.45
    clock.advance(5,cars,lanes,2)
    expect(clock.mustStop(lane,turn)).toBe(true)
  })

  it('takes the longest simultaneous request and ignores the wrong end of a BOTH lane',()=>{
    const {plan,lanes,cars,car} = fixture()
    plan.strategy = 'ACTUATED'
    plan.steps[0].maxGreenTime = 12
    for (const [sensorId,laneId,extensionSeconds] of [['a','west',2],['b','south',3]] as const) {
      plan.sensors.push({id:sensorId,laneId,detectionZoneLength:10})
      plan.steps[0].sensorBindings.push({sensorId,extensionSeconds})
      car(sensorId,laneId,.81)
    }
    const clock = new SignalClock(plan)
    clock.advance(5,cars,lanes,2)
    expect(clock.snapshot().greenDuration).toBe(8)
    lanes.get('south')!.endNodeId = 'a'
    clock.advance(3,cars,lanes,2)
    expect(clock.snapshot().greenDuration).toBe(10)
    cars.clear()
    clock.advance(2,cars,lanes,2)
    expect(clock.snapshot().phase).toBe('YELLOW')
  })
})

describe('S03 connector guidance',()=>{
  it.each([[16.5,9.75,9.75],[25,18.25,6.25],[25,6.25,18.25]])(
    'U24 右转切口 %i，偏移 %i → %i，沿弧长单调转向', (reach,from,to)=>{
      const node: RoadNode = {id:'b',position:{x:0,y:0},elevation:0,connectedSegmentIds:[],
        controlMode:'NONE',polygonVertices:[]}
      const guide = connectorGuide(node,
        {point:{x:-reach,y:from},outward:{x:-1,y:0},elevation:0},
        {point:{x:-to,y:reach},outward:{x:0,y:1},elevation:0})
      const samples = Array.from({length:101},(_,i)=>guide.sample(i/100))
      const angles = samples.slice(1).map((s,i)=>s.heading-samples[i].heading)
      expect(Math.min(...angles)).toBeGreaterThanOrEqual(-1e-6)
      expect(Math.max(...angles)).toBeLessThan(.055)
      expect(samples.at(-1)!.heading).toBeCloseTo(Math.PI/2)
    })

  it('matches both cut tangents and elevations on a right turn',()=>{
    const node: RoadNode = {id:'b',position:{x:0,y:0},elevation:2,connectedSegmentIds:[],
      controlMode:'NONE',polygonVertices:[]}
    const guide = connectorGuide(node,
      {point:{x:-7,y:0},outward:{x:-1,y:0},elevation:1},
      {point:{x:0,y:7},outward:{x:0,y:1},elevation:3})
    expect(guide.sample(0)).toMatchObject({x:-7,y:0,z:1,heading:0})
    expect(guide.sample(1)).toMatchObject({x:0,y:7,z:3,heading:Math.PI/2})
    expect(guide.sample(.5).heading).toBeCloseTo(Math.PI/4)
    expect(guide.sample(.5).z).toBeCloseTo(2)
    expect(guide.length).toBeGreaterThan(Math.hypot(7,7))
    expect(guide.length).toBeLessThan(14)
  })

  it('tracks the short arc across π and discards history on a new connector',()=>{
    const first = trackHeading(undefined,'a',Math.PI-.03,.1)
    const next = trackHeading(first,'a',-Math.PI+.03,.1)
    expect(next.error).toBeCloseTo(.06)
    expect(next.integral).toBeCloseTo(.006)
    expect(trackHeading(next,'b',.5,.1)).toEqual({id:'b',heading:.5,error:0,integral:0})
  })
})

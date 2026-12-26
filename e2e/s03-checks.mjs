import assert from 'node:assert/strict'
import { network } from './s02-checks.mjs'

export function intersection() {
  const n = network()
  n.node('a',-100)
  n.node('b',0)
  n.node('c',0,-100)
  n.node('d',100)
  n.node('e',0,100)
  for (const [id,from,to] of [['w','a','b'],['n','b','c'],['east','b','d'],['s','e','b']]) {
    n.road(id,from,to,{speedLimit:36})
    Object.assign(n.topology.segments.at(-1),{elevation:{startZ:0,endZ:0},profile:{
      ...n.topology.segments.at(-1).profile,totalWidth:8,
    }})
  }
  n.link('b','w0','n0')
  n.link('b','w0','east0')
  n.link('b','s0','n0')
  const set = n.rules.ruleSets[1]
  set.crosswalks = [{id:'cw',nodeId:'b',position:'WEST',isActive:true}]
  const step = lane => ({id:lane,greenLanes:[lane],minGreenTime:5,maxGreenTime:5,yellowTime:2,
    allRedTime:1,sensorBindings:[]})
  const light = set.trafficLight = {id:'light',nodeId:'b',strategy:'FIXED',sensors:[],
    currentStepIndex:0,timeInCurrentStep:0,steps:[step('s0'),step('w0')]}
  return {...n,set,light}
}

async function sample(page,{topology,rules},x,speed,steps,shared=false) {
  return page.evaluate(async ({topology,rules,x,speed,steps,shared}) => {
    const {getSimulationWorker} = await import('/src/workers/index.ts')
    const {DEFAULT_IDM,DEFAULT_MOBIL,DEFAULT_VEHICLE_MIX,MAX_VEHICLES,VEHICLE_BUFFER_STRIDE:stride,
      VEHICLE_BUFFER_OFFSETS:slot} = await import('/src/types/simulation.ts')
    const worker = getSimulationWorker()
    const buffer = new (shared ? SharedArrayBuffer : ArrayBuffer)(MAX_VEHICLES*stride*4)
    const view = new Float32Array(buffer)
    const initial = x == null ? [] : [{type:'CAR',laneIndex:0,progress:x/100,speed,toNodeId:'c'}]
    const od = {pairs:[{fromNodeId:'a',toNodeId:'c',volumePerHour:x == null ? 1e9 : 0}]}
    await worker.init(topology,rules,od,DEFAULT_IDM,DEFAULT_MOBIL,DEFAULT_VEHICLE_MIX,buffer,1972,initial)
    await worker.start()
    const frames = []
    for (let i=0;i<steps;i++) {
      const f = await worker.tick(.1)
      const data = f.vehicleData ?? view
      const get = key => data[slot[key]]
      if (get('guided')) {
        const head = f.flights[0].samples.at(-1)
        if (Math.hypot(head.x-get('headX'),head.y-get('headY'),head.z-get('headZ'))>1e-5)
          throw Error('E02 flight deviates from connector pose at '+f.time)
      }
      frames.push({lane:get('laneIndex'),x:get('progress')*100,v:get('speed'),offset:get('lateralOffset'),
        pose:get('guided') ? ['headX','headY','headZ','heading','pitch'].map(get) : null,
        signal:f.signals?.[0],count:f.vehicleCount,blocked:f.stats.unserved.NO_ROUTE})
    }
    await worker.reset()
    return frames
  },{topology,rules,x,speed,steps,shared})
}

// Cut at -7, crosswalk 3 m, upstream edge of paint at -10.9.
const line = 89.1
export async function checkStopLine(page) {
  const n = intersection()
  n.light.steps[0].minGreenTime = n.light.steps[0].maxGreenTime = 12
  const rows = await sample(page,n,60,9,200)
  const stopped = rows[119]
  console.log('S03 red',stopped.x,stopped.v,'first crossing',(rows.findIndex(r=>r.x>line)+1)/10)
  assert.ok(rows.slice(0,150).every(r=>r.lane===0 && r.x<=line && r.offset===0))
  assert.ok(stopped.x>line-3 && stopped.v<.1)
  assert.ok(rows.slice(150).some(r=>r.x>line))
  assert.ok(rows.every(r=>r.v<=10))
  assert.deepEqual([119,139,149].map(i=>rows[i].signal.phase),['YELLOW','ALL_RED','GREEN'])
}

export async function checkGuidance(page) {
  const n = intersection()
  n.set.trafficLight = null
  const rows = await sample(page,n,70,6,65)
  const turn = rows.filter(r=>r.pose)
  console.log('S03 left',turn.length,'frames, max lane offset',Math.max(...rows.map(r=>Math.abs(r.offset))))
  assert.deepEqual([...new Set(rows.map(r=>r.lane))],[0,1])
  assert.ok(turn.length>=12 && rows.every(r=>!r.offset))
  assert.ok(turn[0].pose[0]<-6 && turn.at(-1).pose[1]<-6)
  for (const [i,{pose:[x,y,z,yaw,pitch]}] of turn.entries()) {
    assert.ok(x<=0 && y<=0 && z===0 && pitch===0 && yaw<=.01 && yaw>=-Math.PI/2-.01)
    if (i) {
      const [a,b,,angle] = turn[i-1].pose
      assert.ok(x>=a && y<=b && Math.hypot(x-a,y-b)<=1.01 && Math.abs(yaw-angle)<.3)
    }
  }
  assert.ok(turn.some(({pose:[x,y]})=>x<-1 && y<-1 && Math.abs(x-y)<1))
  assert.deepEqual(rows,await sample(page,n,70,6,65,true))
  n.topology.laneArrows.push({nodeId:'b',laneId:'w0',isManualOverride:true,allowedDirections:['STRAIGHT']})
  for (const ban of [false,true]) {
    if (ban) {
      n.topology.laneArrows.length = 0
      n.set.turnRestrictions.push({nodeId:'b',fromSegmentId:'w',toSegmentId:'n',restriction:'NO_LEFT'})
    }
    const blocked = await sample(page,n,null,0,20)
    assert.ok(blocked.every(r=>!r.count && !r.pose))
    assert.equal(blocked.at(-1).blocked,20)
  }
}

export async function checkActuation(page) {
  const {light,...n} = intersection()
  const first = light.steps[0]
  first.maxGreenTime = 10
  first.sensorBindings = [{sensorId:'sensor',extensionSeconds:2}]
  light.sensors = [{id:'sensor',laneId:'w0',detectionZoneLength:8}]
  light.strategy = 'SENSOR_ACTUATED'
  const waiting = await sample(page,n,87.1,0,140)
  console.log('S03 actuated restart',(waiting.findIndex(r=>r.v>.01)+1)/10,'at 10s',waiting[99].x)
  assert.ok(waiting.slice(0,130).every(r=>r.v<1e-6))
  assert.ok(waiting[130].v>0)
  assert.deepEqual([49,69,89,99,119,129].map(i=>waiting[i].signal.phase),
    ['GREEN','GREEN','GREEN','YELLOW','ALL_RED','GREEN'])
  assert.deepEqual([49,69,89].map(i=>waiting[i].signal.greenDuration),[7,9,10])
  light.strategy = 'ACTUATED'
  light.sensors[0].detectionZoneLength = 1
  const miss = await sample(page,n,87.1,0,90)
  assert.equal(miss[49].signal.phase,'YELLOW')
  assert.ok(miss[80].v>0)
  light.strategy = 'FIXED_TIMING'
  light.sensors[0].detectionZoneLength = 8
  const fixed = await sample(page,n,87.1,0,80)
  assert.equal(fixed[73].signal.phase,'GREEN')
  assert.equal(fixed[74].signal.phase,'YELLOW')
  // A car still approaching when minimum green expires leaves the zone before the next deadline.
  light.steps.reverse()
  light.strategy = 'ACTUATED'
  Object.assign(light.steps[0],{maxGreenTime:10,allRedTime:0,sensorBindings:first.sensorBindings})
  light.sensors[0].detectionZoneLength = 12
  const passing = await sample(page,n,30,10,91)
  assert.equal(passing[49].signal.greenDuration,7)
  assert.equal(passing[69].signal.phase,'YELLOW')
  assert.equal(passing[89].signal.phase,'GREEN')
  assert.equal(passing[89].signal.stepIndex,1)
}

export async function checkYellow(page) {
  const n = intersection()
  n.light.steps.reverse()
  const near = await sample(page,n,30,10,80)
  const far = await sample(page,n,10,10,80)
  console.log('S03 yellow',near[49].x,far[49].x,near[69].x,far[69].x)
  assert.ok(near[49].x<line && near[65].x>line)
  assert.ok(near[79].lane===1,'clears after entering on yellow')
  assert.ok(far.every(r=>r.x<=line && r.lane===0))
  assert.deepEqual(near,await sample(page,n,30,10,80,true))
  assert.deepEqual(far,await sample(page,n,10,10,80,true))
}

import assert from 'node:assert/strict'

export function network() {
  const topology = {version:1, nodes:[], segments:[], lanes:[], laneArrows:[], halfEdges:[]}
  const rules = {ruleSets:[]}
  function node(id, x, y=0) {
    topology.nodes.push({id, position:{x,y}, connectedSegmentIds:[]})
    rules.ruleSets.push({nodeId:id, laneRestrictions:[], laneConnectors:[], turnRestrictions:[], laneArrows:[]})
  }
  function road(id, from, to, ...configs) {
    const centerLine = [from,to].map(key => {
      const n = topology.nodes.find(item => item.id === key)
      n.connectedSegmentIds.push(id)
      return n.position
    })
    const [a,b] = centerLine
    const length = Math.hypot(b.x-a.x,b.y-a.y)
    const lanes = configs.map(({direction='FORWARD',width=3.5,...rule},index) => {
      const laneId = id+index
      rules.ruleSets.find(s => s.nodeId === from).laneRestrictions.push({laneId, restriction:{
        laneId, speedLimit:50, allowedVehicleTypes:[], allowLeftChange:true, allowRightChange:true,
        markingType:'DASHED_WHITE', isBusOnly:false, ...rule,
      }})
      return {id:laneId,segmentId:id,index,direction,type:'CAR',width}
    })
    topology.lanes.push(...lanes)
    topology.segments.push({id,startNodeId:from,endNodeId:to,length,centerLine,profile:{lanes,median:{type:'NONE',width:0}}})
  }
  function link(at,fromLaneId,toLaneId) {
    rules.ruleSets.find(s => s.nodeId === at).laneConnectors.push({id:fromLaneId+toLaneId,fromLaneId,toLaneId,
      fromAnchor:{x:0,y:0},toAnchor:{x:1,y:0}})
  }
  return {topology,rules,node,road,link}
}

async function run(page, {topology,rules}, options) {
  return page.evaluate(async ({topology,rules,options}) => {
    const {getSimulationWorker} = await import('/src/workers/index.ts')
    const {DEFAULT_IDM, DEFAULT_MOBIL, MAX_VEHICLES, VEHICLE_BUFFER_STRIDE: stride,
      VEHICLE_BUFFER_OFFSETS: slot} = await import('/src/types/simulation.ts')
    const worker = getSimulationWorker()
    const pairs = [{fromNodeId:'a',toNodeId:'c',volumePerHour:options.flow ?? 0}]
    const buffer = new (options.shared ? SharedArrayBuffer : ArrayBuffer)(MAX_VEHICLES * stride * 4)
    const view = new Float32Array(buffer)
    await worker.init(topology,rules,{pairs},{...DEFAULT_IDM,...options.idm},{...DEFAULT_MOBIL,...options.mobil},
      {ratios:[{type:'CAR',ratio:1}]},buffer,1972,options.initial)
    await worker.start()
    const frames = []
    let stats
    for (let i=0;i<options.steps;i++) {
      const frame = await worker.tick(.1)
      const data = frame.vehicleData ?? view
      stats = frame.stats
      if (stats.totalVehicles !== stats.completedVehicles + frame.vehicleCount) throw Error('count mismatch')
      frames.push(Array.from({length:frame.vehicleCount},(_,j) => {
        const get = key => data[j*stride+slot[key]]
        const lane = topology.lanes[get('laneIndex')]
        const length = topology.segments.find(s => s.id === lane.segmentId).length
        return {lane:lane.id, x:get('progress')*length, v:get('speed'), d:get('lateralOffset'),
          changing:get('laneChangeActive'), reverse:get('reverse')}
      }))
    }
    await worker.reset()
    return {frames,stats}
  },{topology,rules,options})
}

export async function checkPlatoon(page) {
  const n = network()
  n.node('a',0)
  n.node('b',70)
  n.node('c',90)
  n.road('in','a','b',{})
  n.road('out','b','c',{speedLimit:5})
  n.link('b','in0','out0')
  const {frames,stats} = await run(page,n,{steps:350, flow:1e9})
  let gap = Infinity, across = Infinity, peak = 0
  for (const row of frames) {
    // Map insertion order is departure order. Never sort away an overtake.
    const pos = car => car.x + (car.lane === 'out0' ? 70 : 0)
    row.forEach((car,i) => {
      if (car.lane === 'out0') peak = Math.max(peak,car.v)
      if (!i) return
      const delta = pos(row[i-1])-pos(car)-4.5
      gap = Math.min(gap,delta)
      if (car.lane !== row[i-1].lane) across = Math.min(across,delta)
    })
  }
  console.log('S02 platoon', {gap,across,peak,arrived:stats.completedVehicles})
  assert.ok(gap >= 2-1e-5 && Number.isFinite(across))
  assert.ok(peak > 1 && peak <= 5/3.6+1e-6)
  assert.ok(stats.completedVehicles > 0)
  const short = network()
  short.node('a',0)
  short.node('b',5)
  short.node('c',205)
  short.road('in','a','b',{})
  short.road('out','b','c',{})
  short.link('b','in0','out0')
  const blocked = await run(page,short,{steps:1,flow:1e9,initial:[car(1,1,0,{type:'BUS'})]})
  assert.equal(blocked.stats.unserved.BLOCKED,1,'bus tail still covers the five-metre entrance')
}

function car(laneIndex,x,speed,extra={}) {
  return {type:'CAR',laneIndex,progress:x/200,speed,...extra}
}

function straight(...configs) {
  const n = network()
  n.node('a',0)
  n.node('b',200)
  n.road('s','a','b',...configs)
  return n
}

// Independent calculation from the preceding frame. Default car, 50 km/h.
function acceleration(ego,front,length=4.5) {
  const v = ego.v
  const gap = front.x-ego.x-length
  const desired = 2+Math.max(0,1.5*v+v*(v-front.v)/(2*Math.sqrt(1.4*2)))
  return 1.4*(1-(v*3.6/50)**4-(desired/gap)**2)
}

export async function checkBraking(page) {
  const initial = [car(0,50,10),car(0,78,4,{type:'BIKE'}),car(0,120,11)]
  const {frames} = await run(page,straight({}),{initial,steps:60})
  const reversed = await run(page,straight({}),{initial:[...initial].reverse(),steps:60,shared:true})
  assert.deepEqual(frames,reversed.frames.map(row => row.reverse()))
  for (const [i,[ego,bike]] of frames.entries()) {
    assert.ok(bike.x-ego.x-1.8 >= 2-1e-5)
    if (i) {
      const [prev,slow] = frames[i-1]
      const predicted = prev.v + .1*Math.max(-4,acceleration(prev,slow,1.8))
      assert.ok(Math.abs(predicted-ego.v)<1e-5)
    }
  }
  const emergency = await run(page,straight({}),{
    initial:[car(0,50,13),car(0,64.4,0,{type:'BUS'}),car(0,95,12)],steps:50,
  })
  assert.equal(emergency.frames[0][0].v,0)
  assert.ok(emergency.frames.every(([ego,bus]) => bus.x-ego.x-12 >= 2-1e-5))
  const slow = await run(page,straight({speedLimit:5}),{steps:10,initial:[car(0,5,5)]})
  assert.ok(slow.frames.every(([ego]) => ego.v <= 5/3.6+1e-6))
  const custom = await run(page,straight({}),{steps:30,initial:[car(0,10,0)],idm:{maxAcceleration:.6,desiredSpeed:1}})
  assert.ok(Math.abs(custom.frames[0][0].v-.06)<1e-6 && custom.frames.at(-1)[0].v <= 1)
}

export async function checkChanges(page) {
  const initial = [car(0,50,10),car(0,78,4,{type:'BIKE'}),car(1,95,10),car(1,39,9),car(1,10,4)]
  const target = {allowedVehicleTypes:['CAR'],allowLeftChange:false,width:3}
  const n = straight({},target)
  const unsafe = await run(page,n,{steps:1,initial})
  const before = initial.map(c => ({x:c.progress*200,v:c.speed}))
  assert.ok(acceleration(before[3],before[0]) < -3 && acceleration(before[4],before[0]) > -3)
  assert.equal(unsafe.frames[0][0].changing,0)
  initial[3] = car(1,44,5)
  const {frames} = await run(page,n,{steps:45,initial})
  const start = frames.findIndex(([ego]) => ego.changing)
  assert.ok(start > 0 && start+20 < frames.length,'unsafe first, then a safe two-second change')
  for (let i=0;i<=start;i++) {
    const [ego,bike,front,back] = i ? frames[i-1] : initial.map(c => ({x:c.progress*200,v:c.speed}))
    const after = acceleration(back,ego)
    const gain = acceleration(ego,front)-acceleration(ego,bike,1.8)-.2*(acceleration(back,front)-after)
    assert.equal(ego.x-back.x-4.5 >= 2 && after >= -3 && gain > .1,i === start)
    if (!i || i === start) console.log('S02 MOBIL',{i,after,gain})
  }
  for (let i=0;i<20;i++) {
    const [ego,bike,front,back] = frames[start+i]
    const t = (i+1)/20
    assert.equal(ego.changing,Number(i<19))
    assert.equal(ego.lane,i<19?'s0':'s1')
    assert.ok(Math.abs((ego.lane==='s1'?3.25:ego.d)-3.25*t*t*(3-2*t))<1e-5)
    assert.ok(Math.min(bike.x-ego.x-1.8,front.x-ego.x-4.5,ego.x-back.x-4.5)>=2-1e-5)
  }
  const safe = initial.slice(0,3).concat(car(1,37,9))
  for (const [threshold,expected] of [[1.62,1],[1.63,0]]) {
    const result = await run(page,n,{initial:safe,steps:1,mobil:{threshold}})
    assert.equal(result.frames[0][0].changing,expected)
  }
  const pair = initial.slice(0,2)
  // U26 同样的跟车差距。信号口前 49 m 已不足以在 30 m 实线前完成两秒换道。
  const approach = straight({},target)
  const queue = [car(0,150,10),car(0,178,4,{type:'BIKE'})]
  const free = await run(page,approach,{initial:queue,steps:1})
  assert.equal(free.frames[0][0].changing,1)
  approach.topology.nodes[1].controlMode='TRAFFIC_LIGHT'
  const stopped = await run(page,approach,{initial:queue,steps:12})
  assert.ok(stopped.frames.every(([ego])=>!ego.changing))
  const upstream = await run(page,approach,{initial:pair,steps:1})
  assert.equal(upstream.frames[0][0].changing,1)
  const divider = approach.rules.ruleSets[0].laneRestrictions[0].restriction
  divider.markingRanges = [{start:.3,end:.4,type:'SOLID_WHITE'},{start:.94,end:1,type:'SOLID_WHITE'}]
  const shortened = await run(page,approach,{initial:queue,steps:1})
  assert.equal(shortened.frames[0][0].changing,1)
  const middle = await run(page,approach,{initial:pair,steps:1})
  assert.equal(middle.frames[0][0].changing,0)
  delete divider.markingRanges
  divider.markingType='NONE'
  const erased = await run(page,approach,{initial:queue,steps:1})
  assert.equal(erased.frames[0][0].changing,1)
  const median = straight({},target)
  median.topology.segments[0].profile.median = {type:'GRASS',width:1}
  for (const input of [
    median,
    straight({allowRightChange:false},target),straight({markingType:'SOLID_WHITE'},target),
    straight({},{direction:'BACKWARD'}),straight({},{isBusOnly:true}),
  ]) {
    const blocked = await run(page,input,{initial:pair,steps:30})
    assert.ok(blocked.frames.every(([ego]) => !ego.changing && ego.lane==='s0'))
  }
  const left = pair.map(v=>({...v,laneIndex:1}))
  const solid = await run(page,straight({markingType:'DOUBLE_SOLID_YELLOW'},{}),{initial:left,steps:30})
  assert.ok(solid.frames.every(([ego])=> !ego.changing && ego.lane==='s1'))
  const reverse = await run(page,straight({direction:'BACKWARD'},{direction:'BACKWARD'}),{
    initial:pair.map(v=>({...v,reverse:true})),steps:20,
  })
  assert.ok(reverse.frames[0][0].d < 0 && reverse.frames.every(([ego])=>ego.reverse))
  assert.equal(reverse.frames.at(-1)[0].lane,'s1')
  for (const x of [50,55]) {
    const overlap = await run(page,n,{initial:[...pair,car(1,x,10),car(1,110,10)],steps:1})
    assert.equal(overlap.frames[0][0].changing,0)
  }
  const race = await run(page,straight({},target,{}),{initial:[...pair,...pair.map(v=>({...v,laneIndex:2}))],steps:1})
  assert.equal(race.frames[0].filter(v=>v.changing).length,1)
}

export async function checkExits(page) {
  const n = straight({},{})
  n.node('c',200,-50)
  n.node('d',250)
  n.node('e',300)
  n.road('turn','b','c',{})
  n.road('east','b','d',{}, {direction:'BACKWARD'})
  n.road('end','d','e',{})
  n.link('b','s0','turn0')
  n.link('b','s1','east0')
  n.link('b','s1','turn0')
  n.topology.laneArrows.push({nodeId:'b',laneId:'s1',allowedDirections:['STRAIGHT'],isManualOverride:true})
  n.link('d','east0','east1')
  n.link('b','east1','turn0')
  const missed = car(1,50,10,{plannedLaneIndex:0,toNodeId:'c'})
  async function trace(vehicle) {
    const {frames,stats} = await run(page,n,{initial:[vehicle],steps:360})
    return {path:[...new Set(frames.flat().map(v=>v.lane))],stats,frames}
  }
  const early = await trace(missed)
  assert.deepEqual(early.path,['s1','s0','turn0'])
  assert.equal(early.stats.completedVehicles,1)
  const restriction = n.rules.ruleSets[0].laneRestrictions[0].restriction
  const late = await trace({...missed,progress:.97})
  restriction.markingType = 'SOLID_WHITE'
  const solid = await trace(missed)
  for (const result of [late,solid]) {
    assert.deepEqual(result.path,['s1','east0','east1','turn0'])
    assert.ok(result.frames.flat().every(v=>!v.changing))
    assert.equal(result.stats.completedVehicles,1)
  }
  n.rules.ruleSets.find(s=>s.nodeId==='d').turnRestrictions.push({
    nodeId:'d',fromSegmentId:'east',toSegmentId:'east',restriction:'NO_UTURN',
  })
  const trapped = await trace(missed)
  assert.deepEqual(trapped.path,['s1'])
  assert.equal(trapped.stats.completedVehicles,0)
  const [stopped] = trapped.frames.at(-1)
  assert.ok(stopped.x>197 && stopped.x<200 && stopped.v<.01)
  restriction.markingType = 'DASHED_WHITE'
  const keep = await run(page,n,{steps:60,initial:[car(0,50,10,{toNodeId:'c'}),car(0,78,4,{type:'BIKE'})]})
  assert.ok(keep.frames.every(([ego])=> !ego.changing && ego.lane==='s0'))

  // Two approaches reach a shared exit in the same step. Both must ultimately get through.
  n.topology.laneArrows.length = 0
  const merge = await run(page,n,{steps:150,initial:[0,1].map(i=>car(i,199.5,10,{toNodeId:'c'}))})
  assert.deepEqual(merge.frames[0].map(v=>v.lane),['turn0','s1'])
  const together = merge.frames.filter(row=>row.length===2 && row.every(v=>v.lane==='turn0'))
  assert.ok(together.length && together.every(([a,b])=>a.x-b.x-4.5 >= 2-1e-5))
  assert.equal(merge.stats.completedVehicles,2)
}

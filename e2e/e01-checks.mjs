import assert from 'node:assert/strict'
import { intersection } from './s03-checks.mjs'
import { network } from './s02-checks.mjs'

export async function checkMetrics(page,shared) {
  const {topology,rules,light} = intersection()
  const [side,main] = light.steps
  side.minGreenTime = side.maxGreenTime = 9
  main.minGreenTime = main.maxGreenTime = 30
  const result = await page.evaluate(async ({topology,rules,shared}) => {
    const {getSimulationWorker} = await import('/src/workers/index.ts')
    const {computeEvaluation} = await import('/src/services/evaluationBridge.ts')
    const {DEFAULT_IDM,DEFAULT_MOBIL,DEFAULT_VEHICLE_MIX,MAX_VEHICLES,VEHICLE_BUFFER_STRIDE:stride,
      VEHICLE_BUFFER_OFFSETS:slot} = await import('/src/types/simulation.ts')
    const worker = getSimulationWorker()
    const buffer = new (shared ? SharedArrayBuffer : ArrayBuffer)(MAX_VEHICLES*stride*4)
    const view = new Float32Array(buffer)
    const od = {pairs:[{fromNodeId:'a',toNodeId:'d',volumePerHour:0}]}
    const run = async (progress,speed) => {
      await worker.init(topology,rules,od,DEFAULT_IDM,DEFAULT_MOBIL,DEFAULT_VEHICLE_MIX,buffer,1972,
        [{type:'CAR',laneIndex:0,progress,speed,toNodeId:'d'}])
      await worker.start()
      const windows = []
      let stopped = 0
      for (let i=0;i<13;i++) {
        const frame = await worker.tick(.1,20)
        const data = frame.vehicleData ?? view
        if (data[slot.speed]===0 && Math.abs(data[slot.progress]-.871)<1e-6) stopped++
        if (frame.laneMetrics.length) {
          const row = frame.laneMetrics.find(m=>m.laneId==='w0')
          const {intersectionResults} = computeEvaluation(frame.laneMetrics, topology)
          const track = await worker.trajectory(frame.stats.windowEnd)
          windows.push({time:frame.time,stats:frame.stats,row,track,grade:intersectionResults[0]?.result.grade})
        }
      }
      return {windows,stopped}
    }
    const red = await run(.871,0)
    rules.ruleSets[1].trafficLight.steps.reverse()
    const green = await run(.871,0)
    const cruise = await run(.2,10)
    await worker.reset()
    return {red,green,cruise}
  },{topology,rules,shared})

  const {red,green,cruise} = result
  const first = red.windows[0]
  console.log('E01', {red:red.windows.map(w=>w.stats.averageDelay),green:green.windows.map(w=>w.stats.averageDelay)})
  assert.equal(red.stopped,6)
  assert.equal(first.stats.averageDelay,null,'no signal crossing during the red light')
  assert.equal(first.time,6)
  assert.equal(first.stats.windowEnd,5)
  // E03 静止车也保留每个时刻，跨批读出的轨迹仅属于已关闭窗口。
  assert.deepEqual(first.track.map(p=>p.time),Array.from({length:50},(_,i)=>(i+1)/10))
  assert.ok(first.track.every(p=>p.speed===0 && p.laneId==='w0' && p.x===first.track[0].x))
  assert.equal(first.row.maxQueueLen,1)
  assert.equal(first.row.currentQueueLen,1)
  assert.equal(first.row.avgSpeed,0)
  assert.equal(first.row.freeFlowSeconds,0)
  assert.ok(Math.abs(cruise.windows[0].row.freeFlowSeconds-5)<1e-8)
  assert.ok(Math.abs(first.row.density-10)<1e-8)
  assert.equal(first.row.throughput,0)
  assert.equal(first.grade,undefined)
  assert.equal(green.windows[0].row.maxQueueLen,1)
  assert.equal(green.windows[0].row.currentQueueLen,0)
  for (const [run,delay] of [[green,0],[red,12],[cruise,0]]) {
    const served = run.windows.filter(w=>w.row.throughput>0)
    assert.equal(served.length,1)
    const {stats,row} = served[0]
    assert.equal(served[0].grade,delay===12?'B':'A')
    assert.equal(stats.delaySamples,1)
    assert.equal(row.approaches[0].nodeId,'b')
    assert.equal(row.throughput,720)
    assert.equal(row.pcuPerHour,720)
    assert.equal(row.vehicleCount,0)
    assert.ok(Math.abs(row.avgDelay-delay)<1e-7)
    assert.ok(Math.abs(stats.averageDelay-delay)<1e-7)
    assert.equal(run.windows.at(-1).stats.averageDelay,null)
    assert.equal(run.windows.at(-1).row.avgSpeed,null)
    assert.equal(run.windows.at(-1).row.maxQueueLen,0)
  }
  assert.ok(Math.abs(cruise.windows[0].row.avgSpeed-10)<1e-8)
  assert.equal(cruise.windows[0].row.maxQueueLen,0)

  // 两端都在同一窗内抵达。驶过的距离分别为 20 和 40 m，总车秒 2+4。
  const n = network()
  n.node('a',0)
  n.node('b',100)
  n.road('road','a','b',{direction:'BOTH',speedLimit:36})
  const {stats,laneMetrics:[lane]} = await page.evaluate(async ({topology,rules,shared}) => {
    const {getSimulationWorker} = await import('/src/workers/index.ts')
    const {DEFAULT_IDM,DEFAULT_MOBIL,DEFAULT_VEHICLE_MIX,MAX_VEHICLES,VEHICLE_BUFFER_STRIDE} =
      await import('/src/types/simulation.ts')
    const worker = getSimulationWorker()
    const buffer = new (shared ? SharedArrayBuffer : ArrayBuffer)(MAX_VEHICLES*VEHICLE_BUFFER_STRIDE*4)
    const od = {pairs:[{fromNodeId:'a',toNodeId:'b',volumePerHour:0}]}
    await worker.init(topology,rules,od,DEFAULT_IDM,DEFAULT_MOBIL,DEFAULT_VEHICLE_MIX,buffer,1972,[
      {type:'CAR',laneIndex:0,progress:.8,speed:10},
      {type:'BUS',laneIndex:0,progress:.6,speed:10,reverse:true},
    ])
    await worker.start()
    await worker.tick(.1,20)
    await worker.tick(.1,20)
    const sample = await worker.tick(.1,10)
    await worker.reset()
    return sample
  }, {topology:n.topology,rules:n.rules,shared})
  console.log('E01 BOTH',lane)
  assert.equal(stats.completedVehicles,2)
  assert.equal(stats.throughput,1440)
  assert.equal(stats.averageDelay,null)
  assert.deepEqual(lane.approaches,[])
  assert.equal(lane.vehicleCount,0)
  assert.equal(lane.throughput,1440)
  assert.equal(lane.pcuPerHour,2160)
  assert.equal(lane.congestionRatio,1.2)
  assert.ok(Math.abs(lane.vehicleSeconds-6)<1e-8)
  assert.ok(Math.abs(lane.freeFlowSeconds-6)<1e-8)
  assert.ok(Math.abs(lane.avgSpeed-10)<1e-8)
  assert.ok(Math.abs(lane.density-12)<1e-8)
}

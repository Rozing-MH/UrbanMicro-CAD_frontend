import assert from 'node:assert/strict'
import { network } from './s02-checks.mjs'

export function corridor() {
  const n = network()
  for (const [id,x,y] of [['a',-90],['b',0],['c',60],['d',150],['e',0,90],['f',60,90]]) n.node(id,x,y)
  for (const [id,from,to] of [['west','a','b'],['mid','b','c'],['east','c','d'],['s','e','b'],['t','f','c']]) {
    n.road(id,from,to,{speedLimit:36})
    const road = n.topology.segments.at(-1)
    road.profile.totalWidth = 8
    road.elevation = {startZ:0,endZ:0}
  }
  const phase = (lane,green) => ({id:lane,greenLanes:[lane],minGreenTime:green,maxGreenTime:green,
    yellowTime:2,allRedTime:1,sensorBindings:[]})
  for (const [nodeId,main,side,out,g,r] of [['b','west0','s0','mid0',14,5],['c','mid0','t0','east0',5,18]]) {
    n.link(nodeId,main,out)
    n.link(nodeId,side,out)
    n.rules.ruleSets.find(s=>s.nodeId===nodeId).trafficLight = {
      nodeId,id:'light'+nodeId,strategy:'FIXED',currentStepIndex:0,timeInCurrentStep:0,sensors:[],
      steps:[phase(main,g),phase(side,r)],
    }
  }
  return {topology:n.topology,rules:n.rules,od:{pairs:[{fromNodeId:'a',toNodeId:'d',volumePerHour:3600}]}}
}

export async function checkReplay(page,isolated) {
  const result = await page.evaluate(async ({topology,rules,od}) => {
    const {VEHICLE_BUFFER_STRIDE:stride,VEHICLE_BUFFER_OFFSETS:s} = await import('/src/types/simulation.ts')
    const {carPaintIndex} = await import('/src/utils/carPaint.ts')
    // The editor's own store stays idle. Only the time source is synthetic.
    const store = playbackStore()
    store.setODMatrix(od)
    store.setVehicleMix({ratios:[{type:'CAR',ratio:.85},{type:'TRUCK',ratio:.15}]})
    let now = 0
    performance.now = () => now
    const start = () => store.start(topology,rules)
    const reset = async () => {
      await store.stop()
      if (store.state!=='IDLE' || store.currentTime || store.vehicleCount || store.stats.totalVehicles ||
          store.signals.size || store.laneMetrics.length || store.getVehicleView().some(Boolean)) throw Error('reset')
    }
    store.setTimeScale(8)
    await start()
    now += 100
    await store.tick()
    if (store.currentTime!==.8) throw Error('8x at 100 ms: '+store.currentTime)
    const shared = !(store.getSharedBuffer() instanceof ArrayBuffer)
    await reset()

    const reference = []
    let queues = 0, visits = new Set(), samples = 0
    const capture = () => {
      const data = store.getVehicleView().slice(0,store.vehicleCount*stride)
      return JSON.stringify([store.currentTime,store.stats,[...store.signals],store.laneMetrics,...data])
    }
    for (const scale of [1,.5,2,4,8]) {
      store.setTimeScale(scale)
      await start()
      for (let step=0;step<1200;) {
        now += scale===.5 ? 200 : 100
        step += Math.max(1,scale)
        const pending = store.tick()
        const pause = scale===4 && step===400 ? store.pause() : null
        const frame = await pending
        if (!frame || frame.time!==step/10 || frame.signals.length!==2 ||
            frame.stats.totalVehicles!==frame.vehicleCount+frame.stats.completedVehicles) {
          throw Error('frame mismatch '+[scale,step,frame?.time])
        }
        if (scale===1) {
          const stopped = [0,0,0], data = store.getVehicleView()
          for (let i=0;i<frame.vehicleCount*stride;i+=stride) {
            const lane = data[i+s.laneIndex]
            const car=frame.flights[i/stride]
            if (data[i+s.paintIndex] !== (car.type==='CAR'?carPaintIndex(car.id):0)) throw Error('paint '+car.id)
            visits.add(lane)
            if (data[i+s.speed]<.5) stopped[lane]++
          }
          if (stopped[0]>=3 && stopped[1]>=3) queues++
          if (frame.laneMetrics.length) {
            if (step%50 || frame.laneMetrics.reduce((sum,row)=>sum+row.vehicleCount,0)!==frame.vehicleCount)
              throw Error('lane snapshot '+step)
            samples++
          }
          reference[step] = capture()
        } else if (capture()!==reference[step]) throw Error('trajectory mismatch '+[scale,step])
        if (pause) {
          await pause
          now += 60000
          if (await store.tick() || store.state!=='PAUSED' || capture()!==reference[step]) throw Error('pause')
          await start()
        }
      }
      if (scale!==8) await reset()
    }
    const summary = {shared,queues,visits:[...visits],samples,active:store.vehicleCount,
      total:store.stats.totalVehicles,arrived:store.stats.completedVehicles,blocked:store.stats.unserved.BLOCKED}
    await reset()
    // Stalled render loop: drain a 4.8 s backlog without skipping or resampling.
    await start()
    now += 600
    for (const step of [20,40,48]) {
      await store.tick()
      if (capture()!==reference[step]) throw Error('backlog '+step)
    }
    if (await store.tick()) throw Error('advanced twice')
    now += 250
    const late = store.tick()
    await reset()
    if (await late || store.getVehicleView().some(Boolean)) throw Error('stale batch')
    await start()
    now += 100
    await store.tick()
    if (capture()!==reference[8]) throw Error('stale replay')
    await reset()
    return summary
  },corridor())
  console.log('S04 corridor',result)
  assert.equal(result.shared,isolated)
  assert.deepEqual(result.visits,[0,1,2])
  assert.equal(result.samples,24)
  assert.ok(result.queues>0 && result.arrived>0 && result.blocked>0 && result.active>0)
  assert.deepEqual([result.total,result.active,result.arrived,result.blocked],[25,19,6,78])
}

export async function checkWorkerReset(page) {
  const runs = await page.evaluate(async ({topology,rules,od}) => {
    const {getSimulationWorker} = await import('/src/workers/index.ts')
    const {DEFAULT_IDM,DEFAULT_MOBIL,DEFAULT_VEHICLE_MIX,MAX_VEHICLES,VEHICLE_BUFFER_STRIDE:stride}
      = await import('/src/types/simulation.ts')
    const worker = getSimulationWorker()
    await worker.init(topology,rules,od,DEFAULT_IDM,DEFAULT_MOBIL,DEFAULT_VEHICLE_MIX,
      new ArrayBuffer(MAX_VEHICLES*stride*4),1972,[{type:'CAR',laneIndex:0,progress:.75,speed:8,toNodeId:'d'}])
    const runs = []
    for (let i=0;i<2;i++) {
      await worker.start()
      const frames = []
      for (let k=0;k<100;k++) {
        const frame = await worker.tick(.1)
        frames.push(JSON.stringify(frame))
        if (!i && k===39) {
          await worker.pause()
          if (JSON.stringify(await worker.tick(.1))!==frames[k]) throw Error('paused frame changed')
          await worker.start()
        }
      }
      runs.push(frames)
      await worker.reset()
    }
    return runs
  },corridor())
  assert.equal(runs[0].findIndex((frame,i)=>frame!==runs[1][i]),-1,'first divergent frame')
}

import assert from 'node:assert/strict'
import {writeFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import os from 'node:os'
import {build,preview} from 'vite'
import {chromium} from 'playwright'

const root = fileURLToPath(new URL('../',import.meta.url))
const outDir = 'e2e/.cache/q01-dist'
const viewport = {width:1920,height:1080}
const duration = 15
const destination = new URL('./.cache/q01-'+Date.now()+'.json',import.meta.url)
const report = {host:{cpu:os.cpus()[0].model,threads:os.cpus().length,bytes:os.totalmem(),
  os:[os.platform(),os.release()],node:process.version,viewport},resources:[],errors:[]}

// Time the real Worker call including window close, vehicle buffer and flight publication, before RPC cloning.
await build({root,logLevel:'error',build:{outDir,rollupOptions:{input:root+'e2e/q01.html'}},
  worker:{plugins:()=>[{
    name:'q01-worker-timing',
    transform(code,id) {
      if (!id.endsWith('/simulation.worker.ts')) return
      const instrumented = code.replace('expose(simApi)',`
        const tick = simApi.tick
        simApi.tick = (dt,steps=1)=>{
          const t = performance.now()
          const result = tick(dt,steps)
          return {...result,computeMs:performance.now()-t,steps,collecting:collecting.length,completed:completed.length}
        }
        expose(simApi)`)
      assert.notEqual(instrumented,code)
      return instrumented
    },
  }]}})
const server = await preview({root,build:{outDir},preview:{host:'127.0.0.1',port:0,open:false}})
let browser
try {
  browser = await chromium.launch({channel:process.env.BROWSER_CHANNEL || 'chrome'})
  const page = await browser.newPage({viewport})
  await page.addInitScript(()=>localStorage.setItem('urbanmicro_jwt','q01-fixture'))
  const cdp = await page.context().newCDPSession(page)
  page.on('pageerror',e=>{console.error(e); report.errors.push(e.message)})
  page.on('console',m=>{if(m.type()==='error'){console.error(m.text());report.errors.push(m.text())}})
  let project
  await page.route('**/api/**',async route=>{
    const req = route.request()
    if (req.method()==='PUT') {
      assert.equal(new URL(req.url()).pathname,'/api/projects/sample/snapshot')
      const snapshot = req.postDataJSON()
      assert.equal(snapshot.baseVersion,project.version)
      project = {...project,...snapshot,version:project.version+1}
    }
    if (!project && req.url().includes('/projects/'))
      project = await page.evaluate(()=>({id:'sample',name:'sample',version:1,...q.sample}))
    const data = req.url().includes('/projects/') ? project : []
    await route.fulfill({json:{code:200,data}})
  })
  await page.goto(server.resolvedUrls.local[0]+'e2e/q01.html')
  await page.waitForFunction(()=>window.q?.ready())
  await page.waitForFunction(()=>q.ready() && q.cityReady())
  await page.evaluate(()=>q.fit())
  const settle = ()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
  async function resources(stage) {
    await settle()
    await cdp.send('HeapProfiler.collectGarbage')
    const heap = await cdp.send('Runtime.getHeapUsage')
    const state = await page.evaluate(()=>q.resources())
    report.resources.push({stage,heap,...state})
    return state
  }
  Object.assign(report.host,{browser:browser.version()},await page.evaluate(()=>q.info()))
  console.log(report.host)
  assert.equal(report.host.junctions,50)
  assert.equal(report.host.signals,50)
  assert.equal(report.host.pairs,30)
  const idle = await resources('idle')
  await page.evaluate(()=>q.start())
  await page.waitForFunction(()=>q.sim.vehicleCount>=520 || q.sim.currentTime>180,null,{timeout:90000})
  assert.ok(await page.evaluate(()=>q.sim.vehicleCount>=520),'insufficient live demand')
  console.log('warm',await page.evaluate(()=>[q.sim.currentTime,q.sim.vehicleCount,q.sim.stats.unserved]))
  await page.evaluate(()=>{q.sim.setTimeScale(1);q.layers(true)})
  await page.waitForFunction(()=>q.resources().lines>500 && q.resources().heat===115)
  await page.waitForTimeout(1500)
  await page.evaluate(()=>q.record(true))
  await page.waitForTimeout(duration*1000)
  Object.assign(report,await page.evaluate(async ()=>{
    q.record(false)
    await q.sim.pause()
    return {frames:q.frames,ticks:q.ticks}
  }))
  const {frames,ticks} = report
  function stats(values) {
    const sorted = [...values].sort((a,b)=>a-b)
    const p = n=>sorted[Math.ceil(n*sorted.length)-1]
    return {count:values.length,median:p(.5),p95:p(.95),max:p(1)}
  }
  const seconds = (frames.at(-1).now-frames[0].now)/1000
  const fps = (frames.length-1)/seconds
  let minFps = Infinity, right = 0
  for (const [i,f] of frames.entries()) {
    if (f.now+1000>frames.at(-1).now) break
    while (right+1<frames.length && frames[right+1].now<=f.now+1000) right++
    minFps = Math.min(minFps,right-i)
  }
  const gaps = frames.slice(1).map((f,i)=>f.now-frames[i].now)
  report.summary = {seconds,fps,minFps,interval:stats(gaps),overBudget:gaps.filter(ms=>ms>1000/60).length,
    worker:stats(ticks.map(t=>t.ms)),batches:ticks.filter(t=>t.steps!==1).length,
    roundTrip:stats(ticks.map(t=>t.roundTripMs)),maxTrajectory:Math.max(...ticks.map(t=>t.collecting+t.completed)),
    windows:ticks.filter(t=>t.metrics).length,minCars:Math.min(...frames.map(f=>f.cars)),
    maxCars:Math.max(...frames.map(f=>f.cars)),calls:frames[0].calls}
  console.log(report.summary)
  assert.ok(frames.every(f=>f.cars>500 && f.cars===f.active && f.heat===115 && f.lines===f.cars))
  assert.ok(seconds>=14.9 && ticks.length>=148 && report.summary.windows>=2)
  assert.ok(ticks.every(t=>Number.isFinite(t.ms) && t.cars>500 && t.signals===50 &&
    t.samples>=t.cars && t.completed>0 && (t.metrics===0 || (t.metrics===230 && t.collecting===0))))
  await resources('paused')
  for(let i=1;i<=3;i++) {
    await page.evaluate(()=>q.layers(false))
    const off = await resources('off'+i)
    assert.equal(off.lines+off.heat,0)
    assert.equal(off.geometries,idle.geometries)
    await page.evaluate(()=>q.layers(true))
    const on = await resources('on'+i)
    assert.ok(on.lines>500 && on.heat===115)
  }
  await page.evaluate(()=>q.sim.stop())
  const reset = await resources('reset')
  assert.equal(reset.lines+reset.heat+reset.history,0)
  const snapshot = ()=>page.evaluate(()=>q.snapshot())
  const initial = await snapshot()
  const profiles = ['arterial-4lane-bus','default-2lane']
  let widened, savedWide
  for (let round=0;round<10;round++) {
    const profile = profiles[round%2]
    for (let x=3;x<=7;x++) {
      const xy = await page.evaluate(args=>q.pick(...args),[x+'_3-'+(x+1)+'_3',profile])
      await settle()
      const n = await page.evaluate(()=>q.upgrades.length)
      await page.mouse.click(...xy)
      await page.waitForFunction(n=>q.upgrades.length>n,n,{timeout:5000})
    }
    if (round===0) {
      widened = await snapshot()
      for (const id of ['3_3-4_3','3_2-3_3','4_3-4_4']) assert.notDeepEqual(widened.roads[id],initial.roads[id])
      assert.notDeepEqual(widened.signals,initial.signals)
      for (const key of ['Control+z','Control+y']) {
        for (let i=0;i<5;i++) await page.keyboard.press(key)
        await settle()
        assert.deepEqual(await snapshot(),key==='Control+z'?initial:widened)
      }
      await page.evaluate(()=>q.save())
      savedWide = project
      assert.equal(savedWide.version,2)
      assert.equal(savedWide.topologyData.lanes.length,240)
    }
    if (round===1) await resources('history10')
  }
  report.upgrades = await page.evaluate(()=>q.upgrades)
  report.summary.upgrade = stats(report.upgrades.map(u=>u.ms))
  console.log('upgrade',report.summary.upgrade)
  assert.ok(report.upgrades.every(u=>u.reused),'unrelated road rebuilt')
  assert.equal(await page.evaluate(()=>q.editor.historyLength),50)
  await resources('history50')
  assert.deepEqual(await snapshot(),initial)
  await page.evaluate(()=>q.save())
  assert.equal(project.version,3)
  assert.equal(project.topologyData.segments.length,115)
  for (let i=1;i<=4;i++) {
    const disposed = await page.evaluate(()=>q.close())
    await page.waitForFunction(()=>!document.querySelector('canvas'))
    await cdp.send('HeapProfiler.collectGarbage')
    report.resources.push({stage:'closed'+i,...disposed,heap:await cdp.send('Runtime.getHeapUsage')})
    assert.deepEqual(disposed,{geometries:0,textures:0})
    if (i===4) project = savedWide
    await page.evaluate(()=>q.open())
    await page.waitForFunction(()=>q.ready())
    await page.waitForFunction(()=>q.cityReady())
    await page.evaluate(()=>q.fit())
    const reopened = await resources('reopened'+i)
    if (i<4) assert.equal(reopened.geometries,idle.geometries)
    assert.deepEqual(await snapshot(),i===4?widened:initial)
  }
  assert.deepEqual(report.errors,[])
  assert.equal(report.summary.batches,0,'require individually timed fixed steps at 1x')
  assert.ok(minFps>=60 && report.summary.worker.max<=10 && report.summary.upgrade.max<=50,'Q01 budget exceeded')
} finally {
  await writeFile(destination,JSON.stringify(report,null,2))
  console.log(fileURLToPath(destination))
  await browser?.close()
  server.httpServer.close()
}

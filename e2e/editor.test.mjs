import { checkUrban } from './urban-checks.mjs'
import { paintTurn } from './u37-checks.mjs'
import { checkCorridorViews, checkReverseFlight, checkSignalViews } from './e02-checks.mjs'
import { checkMetrics } from './e01-checks.mjs'
import { network } from './s02-checks.mjs'
import { checkReplay, checkWorkerReset } from './s04-checks.mjs'
import { checkStopLine, checkGuidance, checkActuation, checkYellow } from './s03-checks.mjs'
import { checkPlatoon, checkBraking, checkChanges, checkExits } from './s02-checks.mjs'
import { bridge10, reachable } from './g01-checks.mjs'
import { checkRenderedPaths } from './render-checks.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { createServer } from 'vite'

// Mount the actual editor in a memory router. All /api requests stay in this test.
const entry = `
import {createApp} from 'vue'
import {createPinia} from 'pinia'
import {createRouter,createMemoryHistory} from 'vue-router'
import App from '/src/App.vue'
import Editor from '/src/views/EditorView.vue'
import '/src/styles/index.css'
import {useRoadNetworkStore} from '/src/stores/roadNetworkStore.ts'
import {useSimulationStore} from '/src/stores/simulationStore.ts'
import {useTrafficRuleStore} from '/src/stores/trafficRuleStore.ts'
import {useEditorStateStore} from '/src/stores/editorStateStore.ts'
import {useProjectStore} from '/src/stores/projectStore.ts'
import {InstancedMesh,Scene,Vector3} from 'three'
Scene.prototype.onBeforeRender = function (_, scene, camera) {
  window.world = scene
  window.viewCamera = camera
  window.project = (x,y,z=0) => {
    const p = new Vector3(x,z,y).project(camera)
    const rect = document.querySelector('canvas').getBoundingClientRect()
    return [rect.x+(1+p.x)*rect.width/2, rect.y+(1-p.y)*rect.height/2]
  }
}
// Observe the actual transform submitted to Three, including cleared instances on reset.
const setMatrix = InstancedMesh.prototype.setMatrixAt
InstancedMesh.prototype.setMatrixAt = function (index, matrix) {
  if (index === 0 && this.userData.vehicleBody) {
    window.carMesh = this
    window.carX = matrix.elements[12]
    window.onCarMatrix?.(matrix)
  }
  return setMatrix.call(this, index, matrix)
}
const router=createRouter({history:createMemoryHistory(),routes:[
  {path:'/:projectId',component:Editor}, {path:'/dashboard',component:{render:()=> '工作台'}},
]})
const {useCatalogStore} = await import('/src/stores/catalogStore.ts')
const pinia = createPinia()
await useCatalogStore(pinia).open()
await router.push('/sample')
createApp(App).use(pinia).use(router).mount('#app')
window.navigate = path => router.push(path)
window.road=useRoadNetworkStore()
window.sim=useSimulationStore()
window.playbackStore=()=>useSimulationStore(createPinia())
window.rules=useTrafficRuleStore()
window.editor=useEditorStateStore()
window.projectStore=useProjectStore()
`

import { profiles, assets, defaults } from '../../Backend/scripts/catalog.mjs'
const sectionSeed = profiles.map(({id,profile})=>({id,profile,name:profile.name,category:'ROAD_SECTION'}))
let server, browser
before(async () => {
  server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    cacheDir: 'e2e/.cache/vite',
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null, proxy: {} },
    plugins: [{
      name: 'editor-fixture',
      resolveId(id) { if (id === '/fixture.js') return id },
      load(id) { if (id === '/fixture.js') return entry },
    }],
  })
  await server.listen()
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome' })
})
after(async () => {
  await browser?.close()
  await server?.close()
})

async function openEditor(t, isolated = true, empty = false, templates = []) {
  const page = await browser.newPage({ viewport: { width: 1510, height: 910 } })
  await page.addInitScript(() => localStorage.setItem('urbanmicro_jwt', 'editor-fixture'))
  t.after(() => page.close())
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const saves = []
  let project = {
    id: 'sample', name: 'sample', version: 1,
    topologyData: { version: 1, nodes: [], lanes: [], segments: [], halfEdges: [], laneArrows: [] },
    ruleData: { ruleSets: [], odConfig: { pairs: [], vehicleMix: { ratios: [{ type: 'CAR', ratio: 1 }] } } },
  }
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.pathname.startsWith('/api/templates/')) {
      const asset = assets.find(t=>url.pathname==='/api/templates/'+t.id)
      if (asset) return route.fulfill({json:{code:200,data:asset}})
    }
    if (url.pathname === '/api/templates') {
      if (req.method() === 'POST') {
        const {name, profile} = req.postDataJSON()
        const template = {id: String(templates.length), name, category: 'CUSTOM', snapshotData: {profile}}
        templates.push(template)
        return route.fulfill({json: {code: 200, data: {...template, profile}}})
      }
      const category = url.searchParams.get('category')
      if (category==='SYSTEM_CONFIG') return route.fulfill({json:{code:200,data:[{snapshotData:defaults}]}})
      if (!category) return route.fulfill({json:{code:200,data:[...templates,...assets.filter(a=>a.category==='VIADUCT'||a.category==='BRIDGE_INTERCHANGE')]}})
      if (category==='ROAD_SECTION') return route.fulfill({json:{code:200,data:sectionSeed}})
      return route.fulfill({json: {code: 200, data: templates.filter(t => !category || t.category === category)}})
    }
    if (req.method() === 'PUT') {
      assert.equal(new URL(req.url()).pathname, '/api/projects/sample/snapshot')
      assert.equal(req.postDataJSON().baseVersion, project.version)
      project = { ...project, ...req.postDataJSON(), version: project.version + 1 }
      saves.push(project)
    }
    return route.fulfill({ json: { code: 200, data: req.url().includes('/projects/') ? project : [] } })
  })
  const headers = isolated ? {
    'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
  } : {}
  await page.route('**/fixture.html', route => route.fulfill({
    contentType: 'text/html', headers,
    body: '<div id="app"></div><script type="module" src="/fixture.js"></script>',
  }))
  await page.goto(server.resolvedUrls.local[0] + 'fixture.html')
  await page.waitForFunction(() => window.road && document.querySelector('canvas'))
  const rect = await page.locator('canvas').first().boundingBox()
  const click = async (x, y) => {
    const px = rect.x + rect.width * x
    const py = rect.y + rect.height * y
    await page.mouse.move(px, py, { steps: 3 })
    await page.mouse.click(px, py)
  }
  const segments = n => page.waitForFunction(count => road.segments.size === count, n)
  await page.keyboard.press('d')
  if (empty) return {page, click, segments, errors, rect}
  await click(.27, .5)
  await click(.73, .5)
  await segments(1)
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    const [fromNodeId, toNodeId] = road.nodes.keys()
    sim.setODMatrix({ pairs: [{ fromNodeId, toNodeId, volumePerHour: 600 }] })
  })
  return { page, click, segments, saves, errors }
}

async function drawingFixture(t) {
  const {page, segments, errors} = await openEditor(t, true, true)
  await page.waitForFunction(() => window.project)
  const at = (x, y) => page.evaluate(([x,y]) => window.project(x, y,
    editor.activeTool === 'ROAD_DRAW' ? road.drawingContext.endElevation : 0), [x,y])
  const move = async (x, y) => page.mouse.move(...await at(x, y))
  const click = async (x, y, button = 'left') => {
    const point = await at(x, y)
    await page.mouse.move(...point)
    await page.mouse.click(...point, {button})
  }
  const key = k => page.keyboard.press(k)
  const state = () => page.evaluate(() => road.drawingContext.state)
  const end = () => page.evaluate(() => road.drawingContext.previewEndPoint)
  const snap = () => page.locator('.hud-snap').innerText()
  return { page, at, move, click, segments, errors, key, state, end, snap }
}

for (const isolated of [true,false]) {
  test('E02: corridor traffic and selected routes, shared memory = '+isolated,async t => {
    const {page,errors} = await openEditor(t,isolated,true)
    await checkCorridorViews(page)
    assert.deepEqual(errors,[])
  })

  test('E01: five-second samples, free flow and twelve seconds stopped, shared memory = '+isolated, async t => {
    const {page,errors} = await openEditor(t,isolated,true)
    await checkMetrics(page,isolated)
    assert.deepEqual(errors,[])
  })

  test('S04: two congested junctions replay at every speed, shared memory = '+isolated, async t => {
    const {page,errors} = await openEditor(t,isolated,true)
    await checkReplay(page,isolated)
    assert.deepEqual(errors,[])
  })
}

async function signalFixture(t) {
  const {page,click,key,segments,errors} = await drawingFixture(t)
  await click(-30,0)
  await click(0,0)
  await segments(1)
  await click(0,-40)
  await segments(2)
  await key('t')
  await click(0,0)
  await page.getByLabel('信控策略').waitFor()
  await page.evaluate(() => {
    const [a,b] = road.segments.values()
    const [from,,to] = road.lanes.keys()
    rules.addLaneConnector({id:'turn',fromLaneId:from,toLaneId:to,fromAnchor:{x:-20,y:0},toAnchor:{x:0,y:-20}})
    const [light] = rules.trafficLights.values()
    rules.updateTrafficLight(light.id,{steps:[{...light.steps[0],greenLanes:[from],minGreenTime:30,
      maxGreenTime:30,yellowTime:2,allRedTime:1}]})
    sim.setODMatrix({pairs:[{fromNodeId:a.startNodeId,toNodeId:b.endNodeId,volumePerHour:36}]})
    sim.setVehicleMix({ratios:[{type:'CAR',ratio:1}]})
    window.nowMs = 0
    performance.now = () => window.nowMs
    window.badges = () => world.children.filter(o=>o.userData.losGrade).map(o=>o.userData.losGrade)
    road.selectNode(light.nodeId)
  })
  await page.getByTitle('评估指标',{exact:true}).click()
  await page.getByTitle('开始仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='RUNNING')
  await page.getByTitle('服务水平评级',{exact:true}).click()
  const advance = async time => {
    await page.evaluate(time=>{window.nowMs=time*1000},time)
    await page.waitForFunction(time=>sim.currentTime===time,time)
  }
  return {page,click,advance,errors}
}

test('U39: match six viaduct terminals to map markers while orbiting',async t=>{
  const {page,errors}=await drawingFixture(t)
  await page.keyboard.press('v')
  await page.getByTitle('项目资源').click()
  page.once('dialog',d=>d.accept())
  await page.locator('.asset-load-btn').filter({hasText:'中式高架'}).click()
  await page.waitForFunction(()=>road.segments.has('viaduct'))
  await page.getByTitle('仿真参数').click()
  await page.getByText('全图定位').click()
  const markers = page.locator('.traffic-labels')
  const verify = async ()=>page.waitForFunction(()=>{
    const nodes = [...document.querySelectorAll('.traffic-labels g')]
    return nodes.length===6 && nodes.every(g=>{
      const n=road.nodes.get(g.dataset.id)
      const [x,y]=project(n.position.x,n.position.y,n.elevation)
      const box=g.querySelector('circle').getBoundingClientRect()
      return Math.hypot(box.x+box.width/2-x,box.y+box.height/2-y)<1
    })
  })
  await verify()
  assert.equal(await markers.locator('.origin text').textContent(),'从 北口 0 m')
  await page.getByRole('button',{name:'东2口',exact:true}).click()
  await page.getByLabel('到西2口',{exact:true}).hover()
  await markers.locator('.highlighted[data-id="low_end_w"]').waitFor()
  assert.equal(await markers.locator('.origin text').textContent(),'从 东2口 +8 m')
  assert.equal(await markers.locator('.highlighted text').textContent(),'到 西2口 0 m')
  await page.screenshot({path:'e2e/.cache/terminals.png'})
  await page.mouse.move(700,410)
  await page.mouse.down({button:'right'})
  await page.mouse.move(810,420,{steps:6})
  await page.mouse.up({button:'right'})
  await verify()
  await page.getByLabel('到西1口',{exact:true}).focus()
  await markers.locator('.highlighted[data-id="high_end_w"]').waitFor()
  await page.getByTitle('横断面模板').click()
  assert.equal(await markers.count(),0)
  assert.deepEqual(errors,[])
})

test('U40: live heat follows vehicle before first window, through turn, pause and arrival',async t=>{
  const {page,click,advance,errors}=await signalFixture(t)
  const [a,b]=await page.evaluate(()=>[...road.segments.keys()])
  const overlay=()=>page.evaluate(()=>world.children.filter(o=>o.name==='heatmap').map(o=>o.userData.segmentId))
  await advance(1)
  await page.getByTitle('流量热力图').click()
  assert.deepEqual(await overlay(),[])
  await page.getByTitle('实时车数热力图').click()
  assert.deepEqual(await overlay(),[a])
  await click(-15,0)
  const legend=page.locator('.viewport-legend')
  assert.match(await legend.innerText(),/所选路段共 1 辆/)
  await advance(6)
  await page.getByTitle('暂停仿真').click()
  await page.waitForFunction(()=>sim.state==='PAUSED')
  assert.deepEqual(await overlay(),[b])
  assert.match(await legend.innerText(),/所选路段共 0 辆/)
  await page.getByTitle('流量热力图').click()
  assert.deepEqual((await overlay()).sort(),[a,b].sort())
  assert.match(await legend.innerText(),/0–5 s/)
  await page.getByTitle('实时车数热力图').click()
  assert.deepEqual(await overlay(),[b])
  await page.evaluate(()=>{projectStore.updateProjectMeta({version:1}); projectStore.markSaved()})
  await page.route('**/api/reports/export',route=>route.fulfill({contentType:'application/pdf',body:'%PDF-'}))
  await page.getByTitle('导出与归档').click()
  const [request]=await Promise.all([
    page.waitForRequest('**/api/reports/export'),
    page.waitForEvent('download'),
    page.getByText('导出 PDF 并归档',{exact:true}).click(),
  ])
  const {heatmapConfig}=request.postDataJSON()
  assert.equal(heatmapConfig.windowEnd,5)
  assert.match(heatmapConfig.legend,/流量 \/ 容量/)
  assert.ok(heatmapConfig.heatmapImage.length>1000)
  await page.locator('dialog[open]').getByText('关闭',{exact:true}).click()
  assert.deepEqual(await overlay(),[b])
  await page.getByTitle('开始仿真').click()
  await page.waitForFunction(()=>sim.state==='RUNNING')
  await advance(9)
  assert.equal(await page.evaluate(()=>sim.stats.windowEnd),5)
  assert.deepEqual(await overlay(),[])
  assert.match(await legend.innerText(),/全网 0 辆/)
  await page.getByTitle('重置仿真').click()
  await page.waitForFunction(()=>sim.state==='IDLE')
  assert.equal(await legend.count(),0)
  assert.deepEqual(errors,[])
})

test('E02: reverse bus follows graded BOTH lane at each batched step',async t=>{
  const {page,errors} = await openEditor(t,false,true)
  await checkReverseFlight(page)
  assert.deepEqual(errors,[])
})

test('E02: heatmap and flight lines at the same published frame',async t=>{
  const {page,click,advance,errors} = await signalFixture(t)
  await checkSignalViews(page,click,advance)
  assert.deepEqual(errors,[])
})

test('E03: export completed trajectory window after arrival', async t => {
  const {page,advance,errors} = await signalFixture(t)
  await advance(10)
  await page.getByTitle('暂停仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='PAUSED')
  assert.equal(await page.evaluate(()=>sim.stats.completedVehicles),1)
  assert.equal(await page.getByTitle('导出与归档').count(),1)
  await page.getByTitle('导出与归档').click()
  const [file] = await Promise.all([page.waitForEvent('download'),page.getByText('车辆轨迹 CSV',{exact:true}).click()])
  const csv = (await import('node:fs')).readFileSync(await file.path(),'utf8')
  assert.match(csv,/到达/)
  assert.ok(csv.trim().split('\n').slice(1).every(line=>+line.split(',')[4]>5 && +line.split(',')[4]<=10))
  assert.deepEqual(errors,[])
})

test('E01: timeline, lane table and signal badge use the same finished window', async t => {
  const {page,advance,errors} = await signalFixture(t)
  const windowLabel = page.locator('.metric-window .stat-value')
  const timelineDelay = page.locator('.stat').filter({hasText:'信控延误估计'}).locator('.stat-value')
  assert.equal(await windowLabel.innerText(),'采集中')
  await advance(6)
  assert.equal(await windowLabel.innerText(),'0–5')
  assert.equal(await timelineDelay.innerText(),'0.0')
  assert.deepEqual(await page.evaluate(()=>badges()),['A'])
  assert.equal(await page.locator('.right-panel .los-grade-inline').first().innerText(),'A')
  assert.match(await page.locator('.right-panel').innerText(),/0\.0 秒\/车/)
  await page.evaluate(()=>{
    road.clearSelection()
    road.selectSegment([...road.segments.keys()][0])
  })
  const table = page.locator('.lane-metric-table')
  assert.match(await table.innerText(),/pcu\/h/)
  const rows = await table.locator('tbody tr').allInnerTexts()
  console.log('E01 displayed lanes',rows)
  assert.match(rows[0],/\b720\b/)
  assert.match(rows[1],/—/)
  await advance(10)
  assert.equal(await windowLabel.innerText(),'5–10')
  assert.equal(await timelineDelay.innerText(),'—')
  assert.deepEqual(await page.evaluate(()=>badges()),[])
  assert.equal(await page.locator('.stat.los').count(),0)
  assert.doesNotMatch(await table.innerText(),/720/)
  await page.getByTitle('重置仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='IDLE')
  assert.equal(await table.count(),0)
  assert.deepEqual(errors,[])
})

test('S04: timeline retains fractional steps across speed changes and pause', async t => {
  const {page,errors} = await openEditor(t)
  await page.evaluate(() => {
    sim.updateODPair(0,{volumePerHour:1e9})
    window.nowMs = 0
    performance.now = () => window.nowMs
  })
  const speed = page.locator('.bottom-timeline .speed-control select')
  const advance = ms => page.evaluate(ms => { window.nowMs+=ms },ms)
  const action = async (title,state) => {
    await page.getByTitle(title,{exact:true}).click()
    await page.waitForFunction(state=>sim.state===state,state)
  }
  await speed.selectOption('0.5')
  await action('开始仿真','RUNNING')
  await advance(120)
  await speed.selectOption('8')
  await advance(5)
  await page.waitForFunction(()=>sim.currentTime===.1)
  await advance(105)
  await page.waitForFunction(()=>sim.currentTime===.9)
  await action('暂停仿真','PAUSED')
  await advance(60000)
  await page.locator('.timeline-track').click()
  assert.equal(await page.evaluate(()=>sim.currentTime),.9)
  assert.equal(await page.locator('.stat').filter({hasText:'已发车'}).locator('.stat-value').innerText(),'1')
  await speed.selectOption('1')
  await action('开始仿真','RUNNING')
  await advance(60)
  await page.waitForFunction(()=>sim.currentTime===1)
  await action('重置仿真','IDLE')
  assert.deepEqual(await page.evaluate(()=>[sim.currentTime,sim.stats.totalVehicles,carMesh.count]),[0,0,0])
  assert.deepEqual(errors,[])
})

test('U01-U08: urban interchange and intersection templates', t => checkUrban(t, openEditor))

test('S04: Worker reset and start replay initial traffic', async t => {
  const {page,errors} = await openEditor(t,true,true)
  await checkWorkerReset(page)
  assert.deepEqual(errors,[])
})

for (const y of [-40,40]) test(`S03 ${y>0?'U24 right':'left'}: a drawn junction renders the Worker head along the edited guide and updates its lamps`, async t => {
  const {page,click,key,segments,errors} = await drawingFixture(t)
  await click(-40,0)
  await click(0,0)
  await segments(1)
  await click(0,y)
  await segments(2)
  await key('t')
  await click(0,0)
  await page.getByLabel('信控策略').waitFor()
  await page.evaluate(async y => {
    const [a,b] = road.segments.values()
    const [from,,to] = road.lanes.keys()
    rules.addLaneConnector({id:'turn',fromLaneId:from,toLaneId:to,fromAnchor:{x:-20,y:0},toAnchor:{x:0,y:y/2}})
    const [light] = rules.trafficLights.values()
    rules.updateTrafficLight(light.id,{steps:[{...light.steps[0],greenLanes:[from],minGreenTime:5,
      maxGreenTime:5,yellowTime:2,allRedTime:1}]})
    sim.setODMatrix({pairs:[{fromNodeId:a.startNodeId,toNodeId:b.endNodeId,volumePerHour:1e9}]})
    sim.setVehicleMix({ratios:[{type:'CAR',ratio:1}]})
    sim.setTimeScale(10)
    const {VEHICLE_BUFFER_OFFSETS:s} = await import('/src/types/simulation.ts')
    window.turnErrors = []
    window.guideErrors = []
    window.onCarMatrix = matrix => {
      const data = sim.getVehicleView()
      if (data?.[s.guided]) {
        const e = matrix.elements
        // Recover the front bumper from the rendered body transform.
        const x = e[12]+2.25*e[8], y = e[14]+2.25*e[10]
        turnErrors.push(Math.hypot(x-data[s.headX],y-data[s.headY]))
        const p = window.drawnGuide
        let best = Infinity
        for (let i=3;i<p.length;i+=3) {
          const u = p[i-3], v = p[i-1], dx = p[i]-u, dy = p[i+2]-v
          const t = Math.min(1,Math.max(0,((x-u)*dx+(y-v)*dy)/(dx*dx+dy*dy)))
          best = Math.min(best,Math.hypot(x-u-t*dx,y-v-t*dy))
        }
        guideErrors.push(best)
      }
    }
    window.lamps = () => {
      const bulbs = world.getObjectByName('signal-lenses')
      const head = bulbs?.userData.heads.find(h=>h.laneId===from)
      return head?.lamps.map(({start})=>bulbs.material.color.clone()
        .fromBufferAttribute(bulbs.geometry.attributes.color,start).getHex())
    }
  },y)
  await key('l')
  await page.evaluate(()=>{
    window.drawnGuide = world.children.find(o=>o.userData.connectorId==='turn').geometry.attributes.position.array.slice()
  })
  const controls = page.locator('.controls .ctrl-btn')
  await controls.first().click()
  await page.waitForFunction(()=>turnErrors.length>3)
  await page.waitForFunction(()=>sim.currentTime>=5 && lamps()?.[1]===0xffdd00)
  await page.waitForFunction(()=>sim.currentTime>=7 && lamps()?.[0]===0xff2222)
  const errorsInMetres = await page.evaluate(()=>turnErrors)
  const guideError = await page.evaluate(()=>Math.max(...guideErrors))
  console.log('S03 rendered head',errorsInMetres.length,Math.max(...errorsInMetres),'to drawn guide',guideError)
  assert.ok(guideError<.02)
  assert.ok(Math.max(...errorsInMetres)<1e-5)
  await controls.nth(2).click()
  await page.waitForFunction(()=>sim.state==='IDLE' && sim.signals.size===0 && lamps()?.[2]===0x00ee44)
  assert.deepEqual(errors,[])
})

test('S02: invalid parameters do not replace inputs or enter undo history', async t => {
  const {page, errors} = await openEditor(t)
  await page.getByTitle('仿真参数').click()
  const speed = page.getByLabel('期望速度 (m/s)')
  const braking = page.getByLabel('舒适减速度 (m/s²)')
  const threshold = page.getByLabel('变道阈值')
  for (const [field,value,expected] of [[speed,'8','8'],[braking,'0','2'],[speed,'','8'],[threshold,'-1','0.1']]) {
    await field.fill(value)
    await field.blur()
    assert.equal(await field.inputValue(),expected)
  }
  await page.locator('button[title*="Ctrl+Z"]').click()
  assert.equal(await speed.inputValue(),'13.9')
  await page.locator('button[title*="Ctrl+Y"]').click()
  assert.equal(await speed.inputValue(),'8')
  assert.deepEqual(errors, [])
})

for (const check of [checkStopLine, checkGuidance, checkActuation, checkYellow]) {
  test('S03: ' + check.name, async t => {
    const {page,errors} = await openEditor(t)
    await check(page)
    assert.deepEqual(errors,[])
  })
}

for (const check of [checkBraking, checkChanges, checkExits]) {
  test('S02: ' + check.name, async t => {
    const {page, errors} = await openEditor(t)
    await check(page)
    assert.deepEqual(errors, [])
  })
}

test('S02: platoon entering a slow lane respects speed and bumper gaps', async t => {
  const {page, errors} = await openEditor(t)
  await checkPlatoon(page)
  assert.deepEqual(errors, [])
})

test('S01 D06: disconnected OD never departs or counts as arrived', async t => {
  const {page, click, segments, key, errors} = await drawingFixture(t)
  await click(-40, 0)
  await click(0, 0)
  await segments(1)
  // U41 同向直线接缝会自动贯通。用没有连接器的直角转弯验证无路拒发。
  await click(0, -40)
  await segments(2)
  await key('Escape')
  const result = await page.evaluate(async () => {
    const {getSimulationWorker} = await import('/src/workers/index.ts')
    const {DEFAULT_IDM, DEFAULT_MOBIL, MAX_VEHICLES, VEHICLE_BUFFER_STRIDE} = await import('/src/types/simulation.ts')
    const worker = getSimulationWorker()
    const [a, b] = road.segments.values()
    const mix = {ratios:[{type:'CAR',ratio:1}]}
    const runs = []
    for (const toNodeId of [b.endNodeId, 'missing']) {
      const od = {pairs:[{fromNodeId:a.startNodeId, toNodeId, volumePerHour:1e10}]}
      const {topology, rules: input} = JSON.parse(JSON.stringify(rules.simulationInput(od, mix)))
      await worker.init(topology, input, od, DEFAULT_IDM, DEFAULT_MOBIL, mix,
        new ArrayBuffer(MAX_VEHICLES * VEHICLE_BUFFER_STRIDE * 4), 1972)
      await worker.start()
      const indices = new Set()
      let frame
      for (let i=0; i<110; i++) {
        frame = await worker.tick(.1)
        for (let j=0; j<frame.vehicleCount; j++) indices.add(frame.vehicleData[j*VEHICLE_BUFFER_STRIDE+4])
      }
      runs.push([[...indices], frame.stats.totalVehicles, frame.stats.completedVehicles, frame.stats.unserved])
    }
    await worker.reset()
    return runs
  })
  assert.deepEqual(result, [[[],0,0,{NO_ROUTE:110}], [[],0,0,{INVALID_OD:110}]])
  await page.evaluate(() => {
    const [a,b] = road.segments.values()
    sim.setODMatrix({pairs:[{fromNodeId:a.startNodeId, toNodeId:b.endNodeId, volumePerHour:1e10}]})
  })
  await page.getByTitle('开始仿真').click()
  await page.locator('.reasons').getByText(/无合法连接路径/).waitFor()
  await page.getByTitle('暂停仿真').click()
  await page.waitForFunction(() => sim.state === 'PAUSED')
  assert.ok(Number(await page.locator('.departures .stat-value').innerText()) > 0)
  assert.equal(await page.evaluate(() => sim.stats.completedVehicles), 0)
  await page.getByTitle('重置仿真').click()
  await page.waitForFunction(() => sim.state === 'IDLE' && !Object.keys(sim.stats.unserved).length)
  assert.deepEqual(errors, [])
})

test('U42: offset turning approaches from either drawing direction',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  const search=page.locator('.left-panel .panel-search input')
  await search.fill('偏心')
  assert.equal(await page.locator('.asset-item').count(),6)
  await page.locator('.asset-item').filter({hasText:'4进2出'}).click()
  await page.locator('.left-panel').screenshot({path:'e2e/.cache/u42.png'})
  await page.locator('.three-viewport').hover()
  await click(-82,0); await click(0,0); await segments(1)
  await page.getByLabel('偏心进口朝向').selectOption('start')
  await click(0,0); await click(82,0); await segments(2)
  await click(0,0); await click(0,56); await segments(3)
  await click(0,0); await click(0,-56); await segments(4)
  await key('v')
  const check=()=>page.evaluate(async()=>{
    const {laneLayout}=await import('/src/utils/roadProfiles.ts')
    const [a,b]=road.segments.values()
    const j=rules.movements.junctions.get(a.endNodeId)
    return {shift:[a,b].map(s=>laneLayout(s.profile).medianCenter),
      exits:[...j.incoming.values()].map(row=>row.directions.join()).sort()}
  })
  const expected={shift:[-3.5,3.5],exits:Array(4).fill(['LEFT','STRAIGHT','STRAIGHT','RIGHT']).flat().sort()}
  assert.deepEqual(await check(),expected)
  await page.evaluate(()=>{viewCamera.position.set(0,103,34);viewCamera.lookAt(0,0,0)})
  await page.locator('.three-viewport').screenshot({path:'e2e/.cache/u42-cross.png'})
  await key('Control+z'); await segments(3)
  await key('Control+y'); await segments(4)
  await reopenRoads(page,4)
  assert.deepEqual(await check(),expected)
  await page.locator('.asset-item').filter({hasText:'3进2出'}).click()
  await key('u')
  await click(-58,0)
  await page.waitForFunction(()=>road.lanes.size===23)
  await key('Control+z')
  await page.waitForFunction(()=>road.lanes.size===24)
  assert.deepEqual(await check(),expected)
  assert.deepEqual(errors,[])
})

async function loadInterchange(page,id) {
  const name=id==='bayi'?'南昌八一大桥':'赣州新世纪大桥'
  await page.keyboard.press('v')
  await page.getByTitle('项目资源').click()
  await page.getByLabel('样例分类').selectOption('BRIDGE_INTERCHANGE')
  assert.equal(await page.locator('.asset-card').count(),2)
  if (id==='bayi') await page.locator('.left-panel').screenshot({path:'e2e/.cache/u43-menu.png'})
  page.once('dialog',d=>d.accept())
  await page.locator('.asset-load-btn').filter({hasText:name}).click()
  await page.waitForFunction(()=>road.segments.size || editor.errorMessage)
  assert.equal(await page.evaluate(()=>editor.errorMessage),null)
}

test('U73: 49 m ramp under free travel and queued vehicles',async t=>{
  const {page,errors}=await openEditor(t,true,true)
  const {node,road,topology,rules}=network()
  node('a',0)
  node('b',49)
  road('ramp','a','b',{speedLimit:40})
  topology.segments[0].profile.ramp=true
  const result=await page.evaluate(async({topology,rules})=>{
    const {getSimulationWorker}=await import('/src/workers/index.ts')
    const {estimateLane}=await import('/src/services/segmentDelay.ts')
    const {DEFAULT_IDM,DEFAULT_MOBIL,DEFAULT_VEHICLE_MIX,MAX_VEHICLES,VEHICLE_BUFFER_STRIDE}=
      await import('/src/types/simulation.ts')
    const worker=getSimulationWorker()
    const run=async(initial)=>{
      const buffer=new ArrayBuffer(MAX_VEHICLES*VEHICLE_BUFFER_STRIDE*4)
      await worker.init(topology,rules,{pairs:[{fromNodeId:'a',toNodeId:'b',volumePerHour:0}]},
        DEFAULT_IDM,DEFAULT_MOBIL,DEFAULT_VEHICLE_MIX,buffer,1972,initial)
      await worker.start()
      await worker.tick(.1,20)
      await worker.tick(.1,20)
      const {laneMetrics:[row]}=await worker.tick(.1,10)
      await worker.reset()
      return {speed:row.avgSpeed*3.6,peak:row.maxQueueLen,...estimateLane(49,1,row)}
    }
    const clear=await run([{type:'CAR',laneIndex:0,progress:0,speed:40/3.6}])
    const queue=await run([28,21,14,7,0].map(x=>({type:'CAR',laneIndex:0,progress:x/49,speed:0})))
    const bike=await run([{type:'BIKE',laneIndex:0,progress:0,speed:25/3.6}])
    return {clear,queue,bike}
  },{topology,rules})
  console.log('U73 ramp',result)
  assert.equal(result.clear.grade,'A')
  assert.ok(result.clear.delay<.01)
  assert.equal(result.bike.grade,'A')
  assert.ok(result.bike.delay<.01)
  assert.equal(result.queue.grade,'F')
  assert.equal(result.queue.peak,5)
  assert.deepEqual(errors,[])
})

test('U72: Bayi delay and LOS estimates and lane signs on Yangming',async t=>{
  const {page,errors}=await drawingFixture(t)
  await loadInterchange(page,'bayi')
  const button=title=>page.getByTitle(title,{exact:true}).click()
  const shot=name=>page.locator('.three-viewport').screenshot({path:'e2e/.cache/u72-'+name+'.png'})
  await page.evaluate(()=>{
    window.nowMs=0
    performance.now=()=>window.nowMs
    sim.setTimeScale(1)
  })
  await button('开始仿真')
  await page.waitForFunction(()=>sim.state==='RUNNING')
  await button('延误热力图')
  assert.match(await page.locator('.viewport-legend').innerText(),/运行仿真满 5 秒/)
  for (const [seconds,title,pattern,name] of [[100,'延误热力图',/路段延误估算/,'delay'],[210,'服务水平评级',/路段 LOS/,'los']]) {
    await page.evaluate(time=>{window.nowMs=time*1000},seconds)
    await page.waitForFunction(t=>sim.currentTime===t,seconds,{timeout:60000})
    await button(title)
    await page.waitForSelector('.traffic-labels .metric')
    assert.match(await page.locator('.legend-title').innerText(),pattern)
    const count=await page.evaluate(async()=>{
      const {useEvaluationStore}=await import('/src/stores/evaluationStore.ts')
      const store=useEvaluationStore()
      const heat=world.children.filter(m=>m.name==='heatmap')
      const metrics=store.display.segments
      const grades={}
      for(const m of metrics.values()) if(m.los) grades[m.los]=(grades[m.los]??0)+1
      const report=store.reportMetrics()
      if(report.laneMetrics.some(row=>'freeFlowSeconds' in row))throw Error('view-only fields in report')
      return {grades,avenue:metrics.get('river-avenue').estimate,bridge:metrics.get('bayi').estimate,
        ramp:metrics.get('north-rise').estimate,heat:heat.length, occupied:[...store.segmentMetrics.values()].filter(m=>m.avgSpeed!==null).length,
        signal:store.networkLOS, reported:report.segmentMetrics.some(m=>m.delay!==null||m.los!==null)}
    })
    console.log('U72',seconds,count)
    assert.ok(count.heat>0)
    assert.equal(count.heat,count.occupied)
    assert.equal(count.signal,null)
    assert.equal(count.reported,false)
    assert.ok(count.grades.A<count.heat)
    if(seconds===210){
      assert.equal(count.avenue.laneNumber,2)
      assert.equal(count.avenue.grade,'D')
      assert.equal(count.bridge.grade,'A')
      assert.equal(count.ramp.grade,'A')
      assert.deepEqual(await page.locator('.grade-count').allTextContents(),
        [...'ABCDEF'].map(g=>(count.grades[g]??0)+' 段'))
      assert.equal(await page.locator('.metric[data-id="river-avenue"] text').textContent(),'D')
      await page.evaluate(()=>road.selectSegment('river-avenue'))
      await button('评估指标')
      assert.match(await page.locator('.viewport-legend').innerText(),/第 2 道 · 速度比 43.2%/)
      assert.match(await page.locator('.lane-metric-table tbody tr').nth(1).innerText(),/6\.1\s+D$/)
      await page.evaluate(()=>road.clearSelection())
    }else{
      assert.deepEqual(await page.locator('.legend-labels span').allTextContents(),['0%','50%','100%'])
    }
    assert.match(await page.locator('.traffic-labels .metric').first().textContent(),seconds===100?/s|停驶/:/^[A-F]$/)
    await shot(name)
  }
  await button('暂停仿真')
  await page.waitForFunction(()=>sim.state==='PAUSED')
  await inspectScene(page,'u72-deck',[78,114,75],[78,7,0])
  await page.mouse.click(...await page.evaluate(()=>project(75,2,7)))
  const signs=page.locator('.lane-signs [data-lane]')
  await signs.nth(3).waitFor()
  assert.equal(await signs.count(),4)
  assert.deepEqual(await signs.locator('.speed').allTextContents(),['60','60','60','60'])
  const verifyAnchors=async()=>assert.equal(await page.evaluate(async()=>{
    const {laneLayout}=await import('/src/utils/roadProfiles.ts')
    const {centers}=laneLayout(road.getSegment('yangming').profile)
    const svg=document.querySelector('.lane-signs')
    const box=svg.getBoundingClientRect()
    const lines=svg.querySelectorAll(':scope > line')
    return lines.length===4 && [...lines].every((line,i)=>{
      const x=box.left+line.x1.baseVal.value,y=box.top+line.y1.baseVal.value
      const [a,b]=project(0,centers[i],7),[c,d]=project(100,centers[i],7)
      return Math.abs((x-a)*(d-b)-(y-b)*(c-a))/Math.hypot(c-a,d-b)<1
    })
  }),true)
  await verifyAnchors()
  const delays=()=>page.evaluate(async()=>{
    const {useEvaluationStore}=await import('/src/stores/evaluationStore.ts')
    return [...useEvaluationStore().display.segments.values()].map(m=>m.delay)
  })
  const beforeEdit=await delays()
  await button('几何属性')
  await page.locator('.rule-row').first().getByLabel('货车').uncheck()
  await page.getByLabel('限速 km/h',{exact:true}).nth(1).fill('40')
  await page.getByLabel('限速 km/h',{exact:true}).nth(1).press('Tab')
  await page.locator('.rule-row').nth(3).getByLabel('公交专用').check()
  await page.waitForFunction(()=>document.querySelector('.lane-signs')?.textContent.includes('专用'))
  assert.match(await signs.first().textContent(),/禁货/)
  assert.equal(await signs.nth(1).locator('.speed').textContent(),'40')
  assert.deepEqual(await delays(),beforeEdit)
  await shot('rules')
  await inspectScene(page,'u72-rotate',[205,104,0],[78,7,0])
  await verifyAnchors()
  await shot('rotate')
  await page.keyboard.press('Control+z')
  await page.waitForFunction(()=>!document.querySelector('.lane-signs').textContent.includes('专用'))
  await page.keyboard.press('Control+y')
  await page.waitForFunction(()=>document.querySelector('.lane-signs').textContent.includes('专用'))
  await button('隐藏评估视图')
  assert.equal(await page.locator('.traffic-labels .metric').count(),0)
  await page.evaluate(()=>road.clearSelection())
  await signs.first().waitFor({state:'detached'})
  assert.deepEqual(errors,[])
})

test('U70: Gan River stays below the Bayi bridge and clear of the riverside streets',async t=>{
  const {page,errors}=await drawingFixture(t)
  const visible=()=>page.evaluate(()=>world.getObjectByName('ground').material.uniforms.riverCount.value>0)
  assert.equal(await visible(),false)
  await loadInterchange(page,'bayi')
  await page.waitForFunction(()=>world.getObjectByName('buildings'))
  assert.equal(await visible(),true)
  await page.getByText('显示网格',{exact:true}).click()
  await inspectScene(page,'gan-overview',[-122,605,56],[-122,0,55.99])
  await inspectScene(page,'gan-bridge',[-478,162,107],[-245,0,-107])
  // 从桥南侧江心取实际渲染像素，防止只有开关变化、水面着色失效。
  const sample=()=>page.evaluate(()=>new Promise(resolve=>{
    viewCamera.position.set(-345,80,5.01)
    viewCamera.lookAt(-345,0,5)
    const previous=world.onAfterRender
    world.onAfterRender=renderer=>{
      world.onAfterRender=previous
      const gl=renderer.getContext(), n=32, data=new Uint8Array(n*n*4)
      gl.readPixels((gl.drawingBufferWidth-n)>>1,(gl.drawingBufferHeight-n)>>1,n,n,gl.RGBA,gl.UNSIGNED_BYTE,data)
      let blue=0
      for(let i=0;i<data.length;i+=4)blue+=data[i+2]-data[i]
      resolve(blue/(n*n))
    }
  }))
  const water=await sample()
  assert.ok(water>60)
  const issues=await page.evaluate(async()=>{
    const {riverInset:inset}=await import('/src/services/river.ts')
    const riverInset=p=>inset(projectStore.sceneSettings.river,p)
    const problems=[]
    const buildings=world.getObjectByName('buildings')
    const matrix=buildings.matrix.clone()
    for(let i=0;i<buildings.count;i++){
      buildings.getMatrixAt(i,matrix)
      const [x,,y]=matrix.elements.slice(12)
      if(riverInset({x,y})>-27)problems.push(['lot',x,y])
    }
    for(const seg of road.segments.values()){
      const depths=seg.centerLine.map(riverInset)
      if(['bayi','bike-deck-in','bike-deck-out'].includes(seg.id)){
        if(depths[0]>=0 || depths.at(-1)>=0 || Math.max(...depths)<100)problems.push(['crossing',seg.id])
      }else if(Math.max(...depths)+seg.profile.totalWidth/2>=0)problems.push(['bank',seg.id])
    }
    return problems
  })
  assert.deepEqual(issues,[])
  await page.evaluate(()=>{
    const shadow=world.getObjectByName('bridge-shadows')
    window.disposed=[]
    for(const obj of [shadow.geometry,shadow.material])obj.addEventListener('dispose',()=>disposed.push(obj.type))
  })
  await page.getByText('街区背景',{exact:true}).click()
  assert.deepEqual(await page.evaluate(()=>disposed),['BufferGeometry','MeshBasicMaterial'])
  assert.equal(await visible(),false)
  assert.ok(await sample()<water-30)
  await page.getByText('街区背景',{exact:true}).click()
  assert.equal(await visible(),true)
  await reopenRoads(page,69)
  assert.equal(await visible(),true)
  await loadInterchange(page,'century')
  await page.waitForFunction(()=>!road.segments.has('bayi'))
  assert.equal(await visible(),false)
  assert.deepEqual(errors,[])
})

for (const id of ['bayi','century']) test('U43: '+id+' bridge interchange',async t=>{
  const {page,errors}=await drawingFixture(t)
  await loadInterchange(page,id)
  const check=()=>page.evaluate(async()=>{
    const {buildRoutes}=await import('/src/services/simulationRoutes.ts')
    const {validateRules,createValidationContext}=await import('/src/services/ruleValidation.ts')
    const {junctionLayout,checkRampFit,clippedSections}=await import('/src/services/junctionGeometry.ts')
    const {topology,rules:input}=rules.simulationInput(sim.odMatrix,sim.vehicleMix)
    const graph=buildRoutes(topology,input), trips=[], defects=[]
    const cuts=new Map()
    for(const n of road.nodes.values())if(n.connectedSegmentIds.length>1){
      const cut=junctionLayout(n,road.segments)
      cuts.set(n.id,cut)
      if(!cut)defects.push(n.id+' missing cut')
      try { checkRampFit(n,road.segments,cut,road.nodes) } catch(e) { defects.push(n.id+' '+e.message) }
    }
    if(defects.length)throw Error(JSON.stringify(defects))
    const paths=topology.segments.map(s=>[s.id,clippedSections(s,cuts)])
    for(const [i,[a,pa]] of paths.entries())for(const [b,pb] of paths.slice(i+1)){
      const A=road.getSegment(a),B=road.getSegment(b)
      const spacing=(A.profile.totalWidth+B.profile.totalWidth)/2
      const shared=[A.startNodeId,A.endNodeId].some(n=>n===B.startNodeId || n===B.endNodeId)
      function overlap(left,right) {
        return left.some(p=>right.slice(1).some((q,k)=>{
          const u=right[k],dx=q.x-u.x,dy=q.y-u.y
          const t=Math.max(0,Math.min(1,((p.x-u.x)*dx+(p.y-u.y)*dy)/(dx*dx+dy*dy)))
          return Math.hypot(p.x-u.x-t*dx,p.y-u.y-t*dy)<spacing-.01 && Math.abs(p.z-u.z-t*(q.z-u.z))<4.5
        }))
      }
      if(!shared && (overlap(pa,pb)||overlap(pb,pa)))defects.push(['edge',a,b])
      for(let j=1;j<pa.length;j++)for(let k=1;k<pb.length;k++){
        const u=pa[j-1],v=pa[j],p=pb[k-1],q=pb[k]
        const dx=v.x-u.x,dy=v.y-u.y,ex=q.x-p.x,ey=q.y-p.y,det=dx*ey-dy*ex
        if(Math.abs(det)<1e-8)continue
        const t=((p.x-u.x)*ey-(p.y-u.y)*ex)/det,r=((p.x-u.x)*dy-(p.y-u.y)*dx)/det
        if(t<0||t>1||r<0||r>1)continue
        const gap=Math.abs(u.z+(v.z-u.z)*t-p.z-(q.z-p.z)*r)
        if(gap<5)defects.push([a,b,gap.toFixed(1)])
      }
    }
    for(const a of graph.defaultStarts.keys()) for(const b of graph.defaultStarts.keys()){
      if(a!==b && Array.isArray(graph.plan(a,b,'CAR',()=>true,()=>0)))trips.push(a+'>'+b)
    }
    if(road.segments.has('bayi'))for(const [a,b] of [['bike-west-out','bike-south'],['bike-north','bike-west-in']]){
      if(!Array.isArray(graph.plan(a,b,'BIKE',()=>true,()=>0))||graph.plan(a,b,'CAR',()=>true,()=>0)!=='RESTRICTED')
        defects.push('bike access '+a)
    }
    if(road.segments.has('bayi')){
      // U67 四道分叉在斜桥，主桥到阳明路保持四道贯通。
      const fork=rules.movements.junctions.get('collector-fork')
      const links=[...fork.incoming.values()].flatMap(({lane:a,exits})=>exits.map(key=>{
        const b=fork.outgoing.get(key)
        return [a.segmentId,a.index,b.segmentId,b.index].join('/')
      })).sort()
      if(links.join()!==['bridge-merge/0/collector/3','collector-east/1/collector/2',
        'collector/0/to-yangming/0','collector/1/collector-east/0'].join())
        defects.push(['collector-fork',links])
      const upper=road.getSegment('yangming')
      if(upper.startNodeId!=='bridgehead'||upper.endNodeId!=='yangming-in')defects.push('upper mainline')
      // 从回环下来的车辆能沿斜桥分别到沿江南北，不能靠地面街巷绕行通过。
      const returning=[...graph.lanes.values()].find(l=>l.reverse && topology.lanes[l.bufferIndex].segmentId==='collector-east')
      for(const [to,exit] of [['north','river-return'],['south','collector-south']]){
        const route=graph.fromLane(returning.id,to,'CAR')
        const used=route?.map(w=>topology.lanes[graph.lanes.get(w.laneId).bufferIndex].segmentId)
        if(!used?.includes(exit))defects.push(['return',to,used])
      }
      for(const [key,count] of [['bayi',4],['yangming',4],['bridge-south',1],
        ['bridge-merge',1],['to-yangming',1],
        ['river-avenue',6],['river-north',4]]){
        if(road.getSegment(key).profile.lanes.length!==count)defects.push(['lanes',key])
      }
      for(const [start,end,ids] of [
        ['yangming-in','loop-fork',['from-yangming','yangming-loop','loop-entry']],
        ['loop-fork','bridgehead',['to-bridge','bridge-entry']],
      ]){
        let node=start
        for(const id of ids){
          const seg=road.getSegment(id)
          if(seg.startNodeId!==node || seg.profile.lanes.length!==1 || seg.profile.lanes[0].direction!=='FORWARD')
            defects.push(['single ramp',id])
          node=seg.endNodeId
        }
        if(node!==end)defects.push(['ramp end',end])
      }
      const {laneLayout}=await import('/src/utils/roadProfiles.ts')
      for(const key of ['xiazheng','service-westbound']){
        const street=road.getSegment(key)
        if(street.elevation.mode!=='GROUND'||!['CAR','BIKE'].every(t=>street.profile.lanes.some(l=>l.type===t)))
          defects.push(['street',key])
        const lanes=street.profile.lanes,bike=lanes.findIndex(l=>l.type==='BIKE')
        const {centers}=laneLayout(street.profile)
        const outer=key==='xiazheng'?Math.min(...centers):Math.max(...centers)
        if(centers[bike]!==outer)defects.push(['cycle curb',key])
      }
      const deck=['collector-south','collector-west','collector','collector-east','collector-rise','collector-over']
      for(const id of deck) {
        const lanes=road.getSegment(id).profile.lanes
        const count=['collector-south','collector-west','collector'].includes(id)?2:1
        if(['FORWARD','BACKWARD'].some(d=>lanes.filter(l=>l.direction===d).length!==count))defects.push('width '+id)
      }
      for(const to of ['east','west']){
        const route=graph.plan('north',to,'CAR',()=>true,()=>0)
        const used=Array.isArray(route) && route.map(w=>topology.lanes[graph.lanes.get(w.laneId).bufferIndex].segmentId)
        if(!used || !used.join('/').includes('north-off/north-rise/north-loop/north-up/collector-south'))
          defects.push(['north',to,used])
      }
      // Check the actual trimmed mesh path as well as the saved centerline.
      for(const [id,rows] of paths){
        if(!road.getSegment(id).profile.id.startsWith('ramp-'))continue
        const turns=rows.slice(1).map((p,i)=>Math.acos(Math.min(1,(p.nx*rows[i].nx+p.ny*rows[i].ny)/
          (Math.hypot(p.nx,p.ny)*Math.hypot(rows[i].nx,rows[i].ny))))*180/Math.PI)
        if(!turns.every(t=>t<=6))defects.push([id,'bend',Math.max(...turns)])
        // U64: reject both a pinched bend and a long flat spot within the arc.
        if(id==='bridge-south' || id==='bridge-merge'){
          for(let i=1;i<rows.length;i++){
            const a=rows[i-1],b=rows[i]
            const k=(a.nx*b.ny-a.ny*b.nx)/Math.hypot(b.x-a.x,b.y-a.y)
            if(id==='bridge-south' ? !(k>.012 && k<.022) : !(Math.abs(k)<.005)){
              defects.push(['curvature',id,i,k])
              break
            }
          }
        }
      }
      for(const id of ['north-loop','river-arc','yangming-loop']){
        const line=road.getSegment(id).centerLine
        const a=line[0],b=line[Math.floor(line.length/2)],c=line.at(-1)
        const u=b.x-a.x,v=b.y-a.y,w=c.x-a.x,z=c.y-a.y,det=2*(u*z-v*w)
        const x=a.x+((u*u+v*v)*z-(w*w+z*z)*v)/det
        const y=a.y+((w*w+z*z)*u-(u*u+v*v)*w)/det
        const radius=p=>Math.hypot(p.x-x,p.y-y)
        const rows=paths.find(([key])=>key===id)[1]
        if(![...line,...rows].every(p=>Math.abs(radius(p)-radius(a))<.01))defects.push(['arc',id])
      }
      for(const [from,to,reverse] of [['south','west',false],['east','south',true]]){
        const route=graph.plan(from,to,'CAR',()=>true,()=>0)
        const used=route.map(w=>graph.lanes.get(w.laneId)).filter(l=>l.reverse===reverse)
          .map(l=>topology.lanes[l.bufferIndex].segmentId).filter(s=>deck.includes(s))
        if(used.join('/')!==(reverse?[...deck].reverse():deck).join('/'))defects.push([from,to,used])
      }
    }
    if(road.segments.has('gannan')){
      // U71 按实走路段检查八个转向，防止用桥下绕行掩盖高架断路。
      const loop=road.getSegment('south-loop-west')
      const top=loop.centerLine[50]
      const pavement=paths.find(([id])=>id===loop.id)[1]
      if(!pavement.some(p=>Math.hypot(p.x-top.x,p.y-top.y)<.01))defects.push('D88 loop')
      for(const [from,to,via] of [
        ['north','west','north-right-turn'],['north','east','north-over'],
        ['west','south','west-right-turn'],['west','north','west-over'],
        ['east','north','east-right-turn'],['east','south','east-over'],
        ['south','east','south-right-turn'],['south','west','south-loop-west'],
        ['west','street-east','bridge-to-street'],['street-north','west','street-to-bridge'],
        ['street-north','street-end','dongjiangyuan-south'],['block-west','block-east','shazhouba-east'],
      ]){
        const route=graph.plan(from,to,'CAR',()=>true,()=>0)
        const used=Array.isArray(route)&&route.map(w=>topology.lanes[graph.lanes.get(w.laneId).bufferIndex].segmentId)
        if(!used || !used.includes(via))defects.push([from,to,via,used])
      }
      for(const {fromNodeId:a,toNodeId:b} of input.odConfig.pairs)
        if(!trips.includes(a+'>'+b))defects.push(['OD',a,b])
    }
    return {size:road.segments.size,trips:trips.sort(),defects,issues:validateRules(createValidationContext()).issues.map(i=>i.message)}
  })
  const result=await check()
  console.log('U43',id,JSON.stringify(result))
  await page.locator('.three-viewport').screenshot({path:'e2e/.cache/u43-'+id+'.png'})
  await page.keyboard.press('l')
  await page.locator('.three-viewport').screenshot({path:'e2e/.cache/u43-'+id+'-links.png'})
  await page.keyboard.press('v')
  await page.getByText('街区背景',{exact:true}).click()
  if (id==='bayi') {
    await page.getByText('显示网格',{exact:true}).click()
    await inspectScene(page,'bayi-south',[-45,202,76.01],[-45,7,76])
    for (const [name,x,y,h] of [['river',-371,382,320],['loop',93,-43,306],['deck',-47,148,242],
      ['fork',-22,0,110],['streets',95,52,535],['cycles',-62,-8,204],['landing',-51,117,155],
      ['collector',-41,150,145]]) {
      await inspectScene(page,'bayi-'+name,[x,h,y+.01],[x,0,y])
    }
    await inspectScene(page,'bayi-overview',[16,351,56],[15,0,52])
    await inspectScene(page,'bayi-split',[-32,165,150],[-33,7,146])
    await inspectScene(page,'bayi-guides',[-58.5,80,158],[-60,7,155])
    await inspectScene(page,'bayi-ring',[78,306,-55],[78,0,-55.01])
  } else {
    await page.getByText('显示网格',{exact:true}).click()
    await inspectScene(page,'century-overview',[0,702,0.01],[0,0,0])
    await inspectScene(page,'century-street',[72,47,19],[-6,0,0])
    await inspectScene(page,'century-underpass',[57,4.6,-30],[6,1,7])
    await inspectScene(page,'century-south',[233,23,260],[198,0,248])
  }
  await page.evaluate(n=>{
    if(n==='bayi'){viewCamera.position.set(5,460,175);viewCamera.lookAt(-25,0,68)}
    else{viewCamera.position.set(0,573,360);viewCamera.lookAt(0,0,0)}
  },id)
  await page.locator('.three-viewport').screenshot({path:'e2e/.cache/u43-'+id+'-detail.png'})
  assert.deepEqual(result.defects,[])
  assert.deepEqual(result.issues,[])
  for(const from of ['west','east','north','south'])for(const to of ['west','east','north','south']){
    if(from!==to)assert.ok(result.trips.includes(from+'>'+to))
  }
  assert.equal(result.trips.length,id==='bayi'?44:38)
  await reopenRoads(page,result.size)
  assert.deepEqual(await check(),result)
  const run=await page.evaluate(async()=>{
    const {getSimulationWorker}=await import('/src/workers/index.ts')
    const {DEFAULT_IDM,DEFAULT_MOBIL,MAX_VEHICLES,VEHICLE_BUFFER_STRIDE,VEHICLE_BUFFER_OFFSETS}=await import('/src/types/simulation.ts')
    const worker=getSimulationWorker()
    const {topology,rules:input}=JSON.parse(JSON.stringify(rules.simulationInput(sim.odMatrix,sim.vehicleMix)))
    const {pairs,vehicleMix}=input.odConfig
    const buffer=new ArrayBuffer(MAX_VEHICLES*VEHICLE_BUFFER_STRIDE*4)
    await worker.init(topology,input,{pairs},DEFAULT_IDM,DEFAULT_MOBIL,vehicleMix,buffer,1972)
    await worker.start()
    const seen=new Set(),bikes=new Map()
    let frame
    const withBikes=road.segments.has('bayi')
    const apex=road.segments.get('south-loop-west')?.centerLine[50]
    let passedLoop=false
    for(let i=0;i<(withBikes?3600:1900);i++){
      frame=await worker.tick(.1)
      for(const [index,f] of frame.flights.entries()){
        const data=frame.vehicleData
        const lane=topology.lanes[data[index*VEHICLE_BUFFER_STRIDE+VEHICLE_BUFFER_OFFSETS.laneIndex]]
        if(lane.type!==f.type)throw Error('车型串行 '+f.type+' '+lane.id)
        for(const p of f.samples){
          seen.add(p.segmentId)
          if(apex && p.segmentId==='south-loop-west' && Math.hypot(p.x-apex.x,p.y-apex.y)<4)passedLoop=true
          if(f.type!=='BIKE')continue
          const path=bikes.get(f.id)??[]
          if(path.at(-1)!==p.segmentId)path.push(p.segmentId)
          bikes.set(f.id,path)
        }
      }
    }
    const active=new Set(frame.flights.map(f=>f.id))
    const rides={}
    for(const [id,path] of bikes)if(!active.has(id))rides[path.join('/')]=(rides[path.join('/')]??0)+1
    await worker.reset()
    return {rides,passedLoop,demand:pairs.length,arrived:frame.stats.completedVehicles,live:frame.vehicleCount,
      total:frame.stats.totalVehicles,unserved:frame.stats.unserved,used:[...seen].sort(),
      missing:topology.segments.filter(s=>!seen.has(s.id)).map(s=>s.id)}
  })
  console.log('U43 run',id,JSON.stringify(run))
  assert.equal(run.demand,id==='bayi'?22:38)
  if(id==='century')assert.ok(run.passedLoop)
  assert.ok(run.arrived>0 && run.total===run.arrived+run.live)
  assert.deepEqual(run.missing,[])
  assert.equal(run.used.length,result.size)
  assert.equal(run.unserved.RESTRICTED??0,0)
  assert.equal(run.unserved.NO_ROUTE??0,0)
  if(id==='bayi'){
    assert.deepEqual(Object.keys(run.rides).sort(),[
      'bike-deck-out/bike-south-loop/bike-yangming/service-westbound/bike-service',
      'bike-xiazheng/xiazheng/bike-park/bike-north-climb/bike-north-loop/bike-deck-in',
    ])
    await page.getByTitle('仿真参数').click()
    const entries=page.locator('.flow nav button').filter({hasText:'骑行'})
    assert.equal(await entries.count(),2)
    await entries.first().click()
    assert.equal(await page.getByLabel('入口合计').inputValue(),'240')
    await page.evaluate(()=>sim.setTimeScale(10))
    await page.getByTitle('开始仿真',{exact:true}).click()
    await page.waitForFunction(()=>{
      const m=world.getObjectByName('body-BIKE')
      if(!m || sim.currentTime<20)return false
      for(let i=0;i<m.count;i++){
        const x=m.instanceMatrix.array[i*16+12]
        if(x>-430 && x<-320)return true
      }
      return false
    })
    await page.getByTitle('暂停仿真',{exact:true}).click()
    await page.waitForFunction(()=>sim.state==='PAUSED')
    await page.locator('.left-panel').screenshot({path:'e2e/.cache/u44-demand.png'})
    const rendered=await page.evaluate(()=>{
      const m=world.getObjectByName('body-BIKE')
      const positions=Array.from({length:m.count},(_,i)=>m.instanceMatrix.array.slice(16*i+12,16*i+15))
      const [x,y,z]=positions.find(([x])=>x>-440 && x<-290)??positions[0]
      viewCamera.position.set(x+4,y+3,z-2)
      viewCamera.lookAt(x,y,z)
      return {bikes:m.count,cars:world.getObjectByName('body-CAR').count,live:sim.vehicleCount}
    })
    console.log('U44 rendered',rendered)
    assert.ok(rendered.bikes>0 && rendered.bikes+rendered.cars===rendered.live)
    assert.equal(await page.locator('.cycle-count').innerText(),'自行车在线 '+rendered.bikes+' 辆 · 橙色车身')
    await page.locator('.three-viewport').screenshot({path:'e2e/.cache/u44-bike.png'})
  }
  assert.deepEqual(errors,[])
})

test('U44: Bayi cycleway and collector keep permissions and demand through undo and redo',async t=>{
  const {page,key,segments,errors}=await drawingFixture(t)
  await key('v')
  await page.getByTitle('项目资源').click()
  page.once('dialog',d=>d.accept())
  await page.locator('.asset-load-btn').filter({hasText:'南昌八一大桥'}).click()
  const count=69
  await segments(count)
  await page.getByText('街区背景',{exact:true}).click()
  await page.getByText('显示网格',{exact:true}).click()
  await page.evaluate(()=>{
    viewCamera.position.set(42,510,296)
    viewCamera.lookAt(-57,0,105)
  })
  await page.locator('.three-viewport').screenshot({path:'e2e/.cache/u44-deck.png'})
  const snapshot=()=>page.evaluate(()=>{
    const {rules:input}=rules.simulationInput(sim.odMatrix,sim.vehicleMix)
    return {ids:[...road.segments.keys()].sort(),od:input.odConfig,
      permissions:input.ruleSets.flatMap(s=>s.laneRestrictions).sort((a,b)=>a.laneId.localeCompare(b.laneId)),
      links:input.ruleSets.flatMap(s=>s.laneConnectors).sort((a,b)=>a.id.localeCompare(b.id))}
  })
  const before=await snapshot()
  await page.evaluate(async()=>{
    const {DeleteSegmentCommand}=await import('/src/commands/deleteRoadCommand.ts')
    const {historyStack}=await import('/src/commands/HistoryStack.ts')
    for(const id of ['bike-xiazheng','collector-east']){
      historyStack.execute(new DeleteSegmentCommand(id),editor.historySessionId)
    }
  })
  await segments(count-2)
  const after=await snapshot()
  for(let i=0;i<2;i++){
    await key('Control+z'); await segments(count-1)
    await key('Control+z'); await segments(count)
    assert.deepEqual(await snapshot(),before)
    if(i===1)break
    await key('Control+y'); await segments(count-1)
    await key('Control+y'); await segments(count-2)
    assert.deepEqual(await snapshot(),after)
  }
  assert.deepEqual(errors,[])
})

test('U65: car paint follows the vehicle buffer without tinting other models',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  page.on('console',msg=>{
    if (/Shader Error|INVALID_OPERATION|VALIDATE_STATUS false/.test(msg.text())) errors.push(msg.text())
  })
  await page.evaluate(()=>editor.setActiveProfile('main-6lane'))
  await click(-90,0)
  await click(90,0)
  await segments(1)
  await key('v')
  await page.getByText('街区背景',{exact:true}).click()
  await page.getByText('显示网格',{exact:true}).click()
  await page.evaluate(()=>{
    const [a,b]=road.nodes.keys()
    sim.setODMatrix({pairs:[[a,b],[b,a]].map(([fromNodeId,toNodeId])=>({fromNodeId,toNodeId,volumePerHour:5400}))})
    sim.setVehicleMix({ratios:[{type:'CAR',ratio:1}]})
    sim.setTimeScale(8)
  })
  await page.getByTitle('开始仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.currentTime>=18 && sim.vehicleCount>=14)
  await page.getByTitle('暂停仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='PAUSED')
  await inspectScene(page,'car-paints',[10,29,34],[0,0,0])
  const result=await page.evaluate(async()=>{
    const {CAR_PAINTS}=await import('/src/utils/carPaint.ts')
    const {VEHICLE_BUFFER_STRIDE:stride,VEHICLE_BUFFER_OFFSETS:s}=await import('/src/types/simulation.ts')
    const mesh=world.getObjectByName('body-CAR')
    const data=sim.getVehicleView(),colors=new Set(),tint=mesh.material.color.clone()
    for(let i=0;i<mesh.count;i++){
      mesh.getColorAt(i,tint)
      colors.add(tint.getHex())
      if(tint.getHex()!==CAR_PAINTS[data[i*stride+s.paintIndex]])throw Error('paint slot '+i)
    }
    return {count:colors.size,other:world.getObjectByName('body-BUS').instanceColor}
  })
  assert.ok(result.count>=5)
  assert.equal(result.other,null)
  assert.deepEqual(errors,[])
})

test('U41: unconfigured straight road, live rule change and blank demand',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await click(-60,0)
  await click(0,0)
  await segments(1)
  await click(60,0)
  await segments(2)
  await key('v')
  await page.getByTitle('仿真参数').click()
  assert.equal(await page.locator('.flow nav button').count(),2)
  await page.getByTitle('开始仿真').click()
  await page.waitForFunction(()=>sim.vehicleCount>0)
  await page.evaluate(()=>{
    const [a,b]=road.segments.values()
    rules.addTurnRestriction({nodeId:a.endNodeId,fromSegmentId:a.id,toSegmentId:b.id,restriction:'NO_STRAIGHT'})
  })
  await page.waitForFunction(()=>sim.state==='PAUSED')
  assert.equal(await page.locator('.flow nav button').count(),1)
  await page.getByTitle('开始仿真').click()
  await page.waitForFunction(()=>sim.isRunning)
  assert.equal(await page.evaluate(()=>rules.movements.allowed.size),1)
  await page.getByTitle('重置仿真').click()
  await page.getByText('添加 OD',{exact:true}).click()
  await page.getByTitle('开始仿真').click()
  await page.locator('.toast').filter({hasText:'缺少起点或终点'}).waitFor()
  assert.equal(await page.evaluate(()=>sim.state),'IDLE')
  assert.deepEqual(errors,[])
})

test('S01: seeded Worker replays directed lanes, restrictions and default demand', async t => {
  const {page, click, segments, key, errors} = await drawingFixture(t)
  await click(-40, 0)
  await click(0, 0)
  await segments(1)
  await click(40, 0)
  await segments(2)
  await key('Escape')
  const runs = await page.evaluate(async () => {
    const {getSimulationWorker} = await import('/src/workers/index.ts')
    const {DEFAULT_IDM, DEFAULT_MOBIL, MAX_VEHICLES, VEHICLE_BUFFER_STRIDE: stride,
      VEHICLE_BUFFER_OFFSETS: slot} = await import('/src/types/simulation.ts')
    const worker = getSimulationWorker()
    const [a,b] = road.segments.values()
    const [east1,west1,east2,west2] = [...road.lanes.keys()]
    const connect = (fromLaneId, toLaneId) => rules.addLaneConnector({
      id:fromLaneId, fromLaneId, toLaneId, fromAnchor:{x:-1,y:0}, toAnchor:{x:1,y:0},
    })
    connect(east1,east2)
    connect(west2,west1)
    const od = (fromNodeId,toNodeId,volumePerHour=36) => [{fromNodeId,toNodeId,volumePerHour}]
    const east = od(a.startNodeId,b.endNodeId)
    const west = od(b.endNodeId,a.startNodeId)
    async function run(pairs, type='CAR', shared=false) {
      const mix = {ratios:[{type,ratio:1}]}
      const {topology,rules:input} = JSON.parse(JSON.stringify(rules.simulationInput({pairs},mix)))
      const buffer = new (shared ? SharedArrayBuffer : ArrayBuffer)(MAX_VEHICLES * stride * 4)
      const view = new Float32Array(buffer)
      await worker.init(topology,input,{pairs},DEFAULT_IDM,DEFAULT_MOBIL,mix,buffer,1972)
      await worker.start()
      const trace = []
      const lanes = new Set()
      let frame
      for (let i=0; i<120; i++) {
        frame = await worker.tick(.1)
        if (frame.stats.totalVehicles !== frame.vehicleCount + frame.stats.completedVehicles) throw Error('count mismatch')
        const data = shared ? view : frame.vehicleData
        const row = []
        for (let j=0; j<frame.vehicleCount*stride; j+=stride) {
          const lane = [data[j+slot.laneIndex],data[j+slot.reverse],data[j+slot.typeIndex]]
          lanes.add(lane.join('/'))
          row.push([...lane,data[j+slot.progress]])
        }
        trace.push(row)
      }
      return {lanes:[...lanes], trace, stats:frame.stats}
    }
    const single = await run(od(a.startNodeId,a.endNodeId))
    const forward = await run(east)
    const backward = await run(west,'CAR',true)
    const zero = await run(od(a.startNodeId,b.endNodeId,0))
    const random = await run([])
    const replay = await run([],'CAR',true)
    const blocked = await run(od(a.startNodeId,b.endNodeId,1e10))
    let restrictedExit
    for (const laneId of [east2,east1]) {
      rules.setLaneRestriction({laneId, speedLimit:40, allowedVehicleTypes:['BUS'], isBusOnly:true,
        allowLeftChange:false,allowRightChange:false,markingType:'SOLID_WHITE'})
      if (laneId === east2) restrictedExit = await run(east)
    }
    const restrictedStart = await run(od(a.startNodeId,a.endNodeId))
    const bus = await run(east,'BUS')
    rules.addTurnRestriction({nodeId:a.endNodeId,fromSegmentId:a.id,toSegmentId:b.id,restriction:'NO_STRAIGHT'})
    const banned = await run(east,'BUS')
    await worker.reset()
    return {single,forward,backward,zero,random,replay,blocked,restrictedExit,restrictedStart,bus,banned}
  })
  for (const [name,lanes] of Object.entries({
    single:['0/0/0'], forward:['0/0/0','2/0/0'], backward:['3/1/0','1/1/0'], bus:['0/0/1','2/0/1'],
  })) {
    const run = runs[name]
    assert.deepEqual(run.lanes,lanes,name)
    assert.equal(run.stats.totalVehicles,1)
    assert.equal(run.stats.completedVehicles,1)
    assert.deepEqual(run.stats.unserved,{})
    assert.ok(run.trace[0][0][3] < .02)
    assert.deepEqual(run.trace.at(-1),[])
    for (const lane of lanes) {
      const samples = run.trace.flat().filter(r => r.slice(0,3).join('/') === lane)
      assert.ok(samples.at(-1)[3] > .95)
      assert.ok(samples.every((r,i) => !i || r[3] > samples[i-1][3]))
    }
  }
  assert.deepEqual(runs.random,runs.replay)
  assert.ok(runs.random.stats.completedVehicles > 0)
  assert.equal(runs.zero.stats.totalVehicles,0)
  assert.deepEqual(runs.zero.stats.unserved,{})
  assert.ok(runs.blocked.stats.unserved.BLOCKED > 0)
  assert.equal(runs.blocked.stats.totalVehicles + runs.blocked.stats.unserved.BLOCKED,120)
  for (const run of [runs.restrictedExit,runs.restrictedStart]) {
    assert.deepEqual(run.stats.unserved,{RESTRICTED:1})
    assert.equal(run.stats.totalVehicles,0)
  }
  assert.deepEqual(runs.banned.stats.unserved,{NO_ROUTE:1})
  assert.equal(runs.banned.stats.totalVehicles,0)
  assert.deepEqual(errors, [])
})

test('S01: left turn needs an allowed connector, BOTH keeps its physical lane index', async t => {
  const {page, click, segments, key, errors} = await drawingFixture(t)
  await click(-40,0)
  await click(0,0)
  await segments(1)
  await click(0,-40)
  await segments(2)
  await key('Escape')
  const result = await page.evaluate(async () => {
    const {getSimulationWorker} = await import('/src/workers/index.ts')
    const {DEFAULT_IDM, DEFAULT_MOBIL, MAX_VEHICLES, VEHICLE_BUFFER_STRIDE: stride,
      VEHICLE_BUFFER_OFFSETS: slot} = await import('/src/types/simulation.ts')
    const worker = getSimulationWorker()
    const [a,b] = road.segments.values()
    const [from,,to] = road.lanes.keys()
    const nodeId = a.endNodeId
    rules.addLaneConnector({id:'left',fromLaneId:from,toLaneId:to,fromAnchor:{x:-1,y:0},toAnchor:{x:0,y:-1}})
    async function run(reverse = false) {
      const mix = {ratios:[{type:'CAR',ratio:1}]}
      const od = {pairs:[{fromNodeId:reverse ? nodeId : a.startNodeId,
        toNodeId:reverse ? a.startNodeId : b.endNodeId, volumePerHour:36}]}
      const {topology,rules:input} = JSON.parse(JSON.stringify(rules.simulationInput(od,mix)))
      if (reverse) topology.lanes[0].direction = 'BOTH'
      await worker.init(topology,input,od,DEFAULT_IDM,DEFAULT_MOBIL,mix,new ArrayBuffer(MAX_VEHICLES*stride*4),1972)
      await worker.start()
      const path = new Set()
      let frame
      for (let i=0; i<110; i++) {
        frame = await worker.tick(.1)
        if (frame.vehicleCount) path.add(frame.vehicleData[slot.laneIndex]+'/'+frame.vehicleData[slot.reverse])
      }
      return [[...path],frame.stats.completedVehicles,frame.stats.unserved]
    }
    const left = await run()
    const both = await run(true)
    road.setLaneArrow({nodeId,laneId:from,isManualOverride:true,allowedDirections:['STRAIGHT']})
    const straight = await run()
    road.removeLaneArrow(nodeId,from)
    rules.addTurnRestriction({nodeId,fromSegmentId:a.id,toSegmentId:b.id,restriction:'NO_LEFT'})
    const banned = await run()
    await worker.reset()
    return {left,both,straight,banned}
  })
  assert.deepEqual(result.left,[['0/0','2/0'],1,{}])
  assert.deepEqual(result.both,[['0/1'],1,{}])
  assert.deepEqual(result.straight,[[],0,{NO_ROUTE:1}])
  assert.deepEqual(result.banned,[[],0,{NO_ROUTE:1}])
  assert.deepEqual(errors,[])
})

test('R01: continue, cancel, drag, Q and input cleanup', async t => {
  const {page, click, move, segments, key, state, errors} = await drawingFixture(t)
  await click(-80, 0)
  await click(0, 0)
  await segments(1)
  await click(0, 60)
  await segments(2)
  assert.equal(await page.evaluate(() => road.nodes.size), 3)
  await key('Escape')
  assert.equal(await state(), 'IDLE')
  await key('q')
  assert.equal(await page.evaluate(() => editor.continuousDrawing), false)
  await click(-70, -30)
  await click(40, -30)
  await segments(3)
  assert.equal(await state(), 'IDLE')
  await move(65, 10)
  await page.mouse.down()
  await move(75, 30)
  await move(65, 10)
  await page.mouse.up()
  assert.equal(await state(), 'IDLE')
  await click(60, 5)
  await move(72, 40)
  await click(72, 40, 'right')
  assert.equal(await state(), 'IDLE')
  await click(72, 40, 'right')
  assert.equal(await page.evaluate(() => editor.activeTool), 'SELECT')
  await key('d')
  await click(60, 5)
  await move(65, 50)
  await key('v')
  assert.equal(await state(), 'IDLE')
  assert.equal(await page.locator('.draw-hud').count(), 0)
  assert.equal(await page.evaluate(() => road.nodes.size), 5)
  await key('d')
  await click(60, 5)
  await move(65, 50)
  await key('Control+z')
  assert.equal(await state(), 'IDLE')
  assert.equal(await page.evaluate(() => road.segments.size), 3)
  await key('Escape')
  assert.equal(await page.evaluate(() => editor.activeTool), 'SELECT')
  assert.deepEqual(errors, [])
})

test('R01: short and overlapping roads stay previews without changing history', async t => {
  const {page, click, move, segments, key} = await drawingFixture(t)
  await click(-60, 0)
  await move(-56, 0)
  assert.match(await page.locator('.draw-hud').innerText(), /过短/)
  await click(-56, 0)
  assert.equal(await page.evaluate(() => road.segments.size), 0)
  await click(60, 0)
  await segments(1)
  await move(-60, 0)
  assert.match(await page.locator('.draw-hud').innerText(), /重叠|已存在/)
  await click(-60, 0)
  await click(0, 0)
  await key('Escape')
  assert.equal(await page.evaluate(() => road.segments.size), 1)
  await key('Control+z')
  await segments(0)
})

test('R02: snap in screen pixels, approach endpoint along road, F6 and mid-road T', async t => {
  const {page, at, click, move, segments, key, snap, errors} = await drawingFixture(t)
  await click(-60, 0)
  await click(60, 0)
  await segments(1)
  await key('Escape')
  await move(0, 0)
  assert.match(await snap(), /分段/)
  await move(60, 0)
  assert.match(await snap(), /节点/)
  for (const delta of [0, -100, 100]) {
    if (delta) {
      await page.mouse.wheel(0, delta)
      await page.waitForTimeout(120)
    }
    const [x, y] = await at(0, 0)
    await page.mouse.move(x, y + 24)
    assert.doesNotMatch(await snap(), /分段|节点/)
    await page.mouse.move(x, y + 9)
    assert.match(await snap(), /分段/)
    await page.mouse.move(x, y + 15)
    assert.match(await snap(), /分段/)
    await page.mouse.move(x, y + 20)
    assert.doesNotMatch(await snap(), /分段/)
  }
  await move(0, 0)
  await key('F6')
  assert.doesNotMatch(await snap(), /分段/)
  await key('F6')
  assert.match(await snap(), /分段/)
  await click(0, 0)
  await move(2, 65)
  await page.keyboard.down('Shift')
  assert.match(await snap(), /垂直/)
  assert.match(await page.locator('.hud-metrics').innerText(), /最小夹角 90°/)
  await click(2, 65)
  await page.keyboard.up('Shift')
  await segments(3)
  assert.deepEqual(await page.evaluate(() => [...road.nodes.values()].map(n => n.connectedSegmentIds.length).sort()), [1,1,1,3])
  assert.deepEqual(errors, [])
})

test('U22: dragging down with the middle button moves the camera towards screen top', async t=>{
  const {page,errors}=await drawingFixture(t)
  const center=await page.evaluate(()=>project(0,0))
  const drag=async(button,dx,dy)=>{
    await page.mouse.move(...center)
    await page.mouse.down({button})
    await page.mouse.move(center[0]+dx,center[1]+dy,{steps:5})
    await page.mouse.up({button})
    return page.evaluate(()=>project(0,0))
  }
  for(const rotation of [0,115]){
    if(rotation) await drag('right',rotation,0)
    const [x,y]=await drag('middle',0,65)
    assert.ok(y>center[1]+10 && Math.abs(x-center[0])<.1)
    const [,back]=await drag('middle',0,-65)
    assert.ok(Math.abs(back-center[1])<.1)
    assert.ok((await drag('middle',50,0))[0]>center[0]+10)
    await drag('middle',-50,0)
  }
  assert.equal(await page.evaluate(()=>road.segments.size),0)
  assert.deepEqual(errors,[])
})

test('U36: type the start height before and after the first click, protect a shared node',async t=>{
  const {page,key,click,move,segments,errors}=await drawingFixture(t)
  const start=page.getByLabel('起点高程 (m)',{exact:true})
  const end=page.getByLabel('终点高程 (m)',{exact:true})
  const set=async (input,value)=>{await input.fill(String(value)); await input.press('Enter')}
  await key('q')
  await set(start,7.25)
  await click(-75,0)
  assert.equal(await end.inputValue(),'7.25')
  await set(end,0)
  await set(start,8.75)
  await move(-30,0)
  assert.match(await page.locator('.hud-reason').innerText(),/坡度超限/)
  await move(65,0)
  assert.match(await page.locator('.hud-metrics').innerText(),/高差 -8.75m/)
  await page.locator('.three-viewport').screenshot({path:fileURLToPath(new URL('./.cache/g04/start-height.png',import.meta.url))})
  await click(65,0)
  await segments(1)
  const saved=await sectionState(page)
  assert.deepEqual(saved.segments[0].elevation,{startZ:8.75,endZ:0,mode:'BRIDGE'})
  await click(65,0)
  assert.ok(await start.isDisabled())
  await key('Escape')
  await key('Control+z')
  await segments(0)
  await key('Control+y')
  await segments(1)
  await reopenRoads(page,1)
  assert.deepEqual(await sectionState(page),saved)
  assert.deepEqual(errors,[])
})

test('U36: detach the continued start without moving the previous road',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await click(-70,0)
  await click(0,0)
  await segments(1)
  const first=await sectionState(page)
  await page.getByRole('button',{name:'独立调整起点'}).click()
  for(const label of ['起点高程 (m)','终点高程 (m)']){
    const input=page.getByLabel(label,{exact:true})
    await input.fill('6.5')
    await input.press('Enter')
  }
  await click(70,0)
  await segments(2)
  await key('Escape')
  const both=await sectionState(page)
  assert.equal(both.nodes.length,4)
  assert.deepEqual(both.segments.find(s=>s.id===first.segments[0].id),first.segments[0])
  assert.deepEqual(both.segments.find(s=>s.id!==first.segments[0].id).elevation,{startZ:6.5,endZ:6.5,mode:'BRIDGE'})
  await key('Control+z')
  await segments(1)
  assert.deepEqual(await sectionState(page),first)
  assert.deepEqual(errors,[])
})

test('U37: turn curve, automatic straight guides, erase and replay',async t=>{
  const fixture=await drawingFixture(t)
  const {page,click,key,segments,errors}=fixture
  const {choose,inspect,automatic,painted,hidden}=await paintTurn(page,fixture,segments)
  for(const [k,state] of [['z',painted],['z',automatic],['y',painted],['y',hidden]]) {
    await key('Control+'+k)
    assert.deepEqual(await inspect(),state)
  }
  await choose('直线')
  await choose('白实线')
  await click(-10,-5)
  await click(-10,6)
  const both=await inspect()
  assert.equal(both.lines[1].type,'SOLID_WHITE')
  assert.ok(!both.lines[1].control && both.custom>hidden.custom)
  await choose('擦除')
  await click(-10,-2)
  assert.deepEqual(await inspect(),hidden)
  await key('v')
  await click(0,0)
  await page.getByLabel('显示直行辅助线').check()
  assert.deepEqual(await inspect(),painted)
  await page.getByLabel('显示直行辅助线').uncheck()
  await reopenRoads(page,4)
  assert.deepEqual(await inspect(),hidden)
  await key('r')
  await choose('路口')
  await choose('直行线开关')
  await inspectScene(page,'turn-marking',[0,45,14],[0,0,0])
  await click(0,0)
  assert.deepEqual(await inspect(),painted)
  await inspectScene(page,'turn-straight',[0,45,14],[0,0,0])
  assert.deepEqual(errors,[])
})

test('U38: skew turn snaps at both ends, reverses and keeps manual curves',async t=>{
  const {page,click,move,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-4lane'))
  await click(-70,0)
  await click(70,0)
  await segments(1)
  await click(-25,-50)
  await click(25,50)
  await segments(4)
  await key('r')
  const choose=name=>page.getByRole('group',{name:'标线画笔'}).getByRole('button',{name,exact:true}).click()
  const lines=()=>page.evaluate(()=>[...road.nodes.values()].flatMap(n=>n.junctionLines ?? []))
  await choose('路口')
  await choose('白实线')
  await move(0,0)
  const anchors=()=>page.evaluate(()=>world.getObjectByName('divider:junction')?.children
    .filter(o=>o.geometry.type==='SphereGeometry').map(o=>({x:o.position.x,y:o.position.z})))
  const dots=await anchors()
  assert.equal(dots.length,8)
  const a=dots.find(p=>p.x<0 && Math.abs(p.y-4.5)<.01)
  const b=dots.filter(p=>p.y<-6).sort((p,q)=>q.x-p.x)[0]
  assert.ok(Math.abs((2*b.x-b.y)/Math.sqrt(5)-4.5)<.01)
  const start=()=>click(a.x-4,a.y+.4)
  const end=()=>click(b.x-1.6,b.y-4)
  await start()
  await click(a.x-4,-4.5)
  await click(0,0)
  assert.deepEqual(await lines(),[])
  await move(b.x-1.6,b.y-4)
  const preview=()=>page.evaluate(()=>world.getObjectByName('divider:junction')?.children
    .find(o=>o.geometry.type==='BufferGeometry')?.geometry.attributes.position.count)
  assert.ok(await preview()>0)
  await end()
  const [turn]=await lines()
  assert.deepEqual(turn.start,a)
  assert.deepEqual(turn.end,b)
  assert.equal(turn.control.y,a.y)
  assert.ok(Math.abs(2*(turn.control2.x-b.x)-(turn.control2.y-b.y))<.01)
  assert.equal(turn.type,'SOLID_WHITE')
  await choose('直行线开关')
  await click(0,0)
  await choose('转向曲线')
  await end()
  await start()
  assert.deepEqual((await lines())[1],{...turn,start:b,end:a,control:turn.control2,control2:turn.control})
  await key('Control+z')
  assert.deepEqual(await lines(),[turn])
  await inspectScene(page,'auto-turn',[0,55,10],[0,0,0])
  // 同一条进口再向右转。关闭自动直行线后仍能拾取路段分界线。
  const right=dots.filter(p=>p.y>6).sort((p,q)=>p.x-q.x)[0]
  await choose('白虚线')
  await start()
  await move(right.x,right.y)
  assert.ok(await preview()>0)
  await inspectScene(page,'turn-preview',[0,55,10],[0,0,0])
  await click(right.x,right.y)
  assert.deepEqual((await lines())[1].end,right)
  await key('Control+z')
  await choose('手调曲线')
  await click(-5,1)
  await click(5,1)
  assert.deepEqual(await lines(),[turn])
  await click(0,5)
  const manual=(await lines())[1]
  assert.ok(manual.control && !manual.control2)
  await key('Control+z')
  assert.deepEqual(errors,[])
})

test('U38: short link picks the closer junction before checking the draft',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-4lane'))
  await click(-80,0)
  await click(80,0)
  await segments(1)
  for (const x of [-16,16]) {
    await click(x,-50)
    await click(x,50)
    await segments(x<0 ? 4 : 7)
  }
  await key('r')
  await page.getByRole('group',{name:'标线画笔'}).getByRole('button',{name:'路口',exact:true}).click()
  const lines=()=>page.evaluate(()=>[...road.nodes.values()].flatMap(n=>n.junctionLines ?? []))
  await click(-32,4.5)
  await click(2,4.5)
  assert.deepEqual(await lines(),[])
  await click(-11.5,-16)
  const [turn]=await lines()
  assert.deepEqual(turn.start,{x:-13,y:4.5})
  assert.deepEqual(turn.end,{x:4.5,y:-13})
  assert.deepEqual(errors,[])
})

test('U29: choose two points, cancel or repaint only that divider, replay and reopen',async t=>{
  const {page,move,click,segments,key,errors}=await drawingFixture(t)
  await page.evaluate(()=>editor.setActiveProfile('main-4lane'))
  await click(-80,0)
  await click(80,0)
  await segments(1)
  await key('r')
  const tool=page.getByRole('group',{name:'标线画笔'})
  const read=()=>page.evaluate(()=>[...rules.laneRestrictions.values()])
  const hint=()=>page.locator('.viewport-hint').innerText()
  await click(40,4.5)
  await move(10,4.5)
  assert.match(await hint(),/30\.\d m/)
  await click(10,-4.5)
  assert.deepEqual(await read(),[])
  await key('Escape')
  assert.match(await hint(),/起点/)
  await click(40,4.5)
  await click(40,4.5)
  assert.deepEqual(await read(),[])
  await click(10,4.5)
  const solid=await read()
  const [r]=solid[0].markingRanges
  assert.equal(r.type,'SOLID_WHITE')
  assert.ok(Math.abs(r.start*160-90)<.5 && Math.abs(r.end*160-120)<.5)
  assert.equal(solid[0].allowRightChange,true)
  for(const [label,type] of [['白虚线','DASHED_WHITE'],['擦除','NONE'],['恢复默认',null]]) {
    await tool.getByText(label).click()
    await click(18,4.5)
    await click(30,4.5)
    const ranges=(await read())[0].markingRanges
    assert.deepEqual(ranges.map(r=>r.type),['SOLID_WHITE',type,'SOLID_WHITE'].filter(Boolean))
    assert.equal(ranges[0].start,r.start)
    assert.equal(ranges.at(-1).end,r.end)
  }
  const split=await read()
  for(let i=0;i<3;i++) await key('Control+z')
  assert.deepEqual(await read(),solid)
  for(let i=0;i<3;i++) await key('Control+y')
  assert.deepEqual(await read(),split)
  await reopenRoads(page,1)
  assert.deepEqual(await read(),split)
  assert.deepEqual(errors,[])
})

test('U29: shorten and extend the automatic approach solid from the stop line',async t=>{
  const {page,click,segments,key,errors}=await drawingFixture(t)
  await page.evaluate(()=>editor.setActiveProfile('main-4lane'))
  await key('q')
  await click(-80,0)
  await click(80,0)
  await segments(1)
  await click(0,-60)
  await click(0,60)
  await segments(4)
  await key('v')
  await click(0,0)
  await page.getByLabel('控制方式').selectOption('TRAFFIC_LIGHT')
  await page.evaluate(()=>document.activeElement.blur())
  await key('r')
  const extent=()=>page.evaluate(()=>{
    const seg=[...road.segments.values()].find(s=>s.centerLine[0].x===-80)
    const mesh=world.children.find(o=>o.userData.segmentId===seg.id && o.userData.markingKind==='WHITE_SOLID')
    const p=mesh.geometry.attributes.position
    const points=Array.from({length:p.count},(_,i)=>i).filter(i=>Math.abs(p.getZ(i)-4.5)<.5)
    return [Math.min(...points.map(i=>p.getX(i))),Math.max(...points.map(i=>p.getX(i)))]
  })
  const [from,stop]=await extent()
  assert.ok(Math.abs(stop-from-30)<.01,JSON.stringify([from,stop]))
  for (const m of [12,40,18]) {
    await click(stop,4.5)
    await click(stop-m,4.5)
    const [start,end]=await extent()
    assert.ok(Math.abs(end-start-m)<.5 && end===stop,JSON.stringify([start,end,m]))
  }
  await page.getByRole('group',{name:'标线画笔'}).getByText('擦除').click()
  await click(stop-5,4.5)
  await click(stop,4.5)
  const [kept,erased]=await extent()
  assert.ok(Math.abs(kept-stop+18)<.5 && Math.abs(erased-stop+5)<.5,JSON.stringify([kept,erased,stop]))
  await key('Control+z')
  await key('Control+z')
  assert.ok(Math.abs((await extent())[0]-stop+40)<.5)
  await key('Control+y')
  await reopenRoads(page,4)
  assert.ok(Math.abs((await extent())[0]-stop+18)<.5)
  assert.deepEqual(errors,[])
})

test('U28: paint the near divider, preserve restrictions, undo, redo and reopen',async t=>{
  const {page,move,click,segments,key,errors}=await drawingFixture(t)
  await page.evaluate(()=>editor.setActiveProfile('main-4lane'))
  await click(-80,0)
  await click(80,0)
  await segments(1)
  await key('v')
  await click(0,4.5)
  const speed=page.getByLabel('限速 km/h',{exact:true}).first()
  await speed.fill('35')
  await speed.blur()
  const read=()=>page.evaluate(()=>[...rules.laneRestrictions.values()])
  const before=await read()
  assert.equal(before[0].speedLimit,35)
  await key('r')
  const tool=page.getByRole('group',{name:'标线画笔'})
  await tool.waitFor()
  await tool.getByText('整段').click()
  await move(0,4.5)
  const highlight=()=>page.evaluate(()=>world.children.filter(o=>o.name.startsWith('divider:')).length)
  assert.equal(await highlight(),1)
  await key('v')
  assert.equal(await highlight(),0)
  await key('r')
  await click(0,0)
  assert.deepEqual(await read(),before)
  await click(0,4.5)
  const solid=await read()
  assert.deepEqual(solid,[{...before[0],markingType:'SOLID_WHITE',allowLeftChange:false,allowRightChange:false}])
  await tool.getByText('擦除').click()
  await click(0,4.5)
  assert.equal((await read())[0].markingType,'NONE')
  await tool.getByText('恢复默认').click()
  await click(0,4.5)
  assert.deepEqual(await read(),before)
  await tool.getByText('白实线').click()
  await click(0,-4.5)
  assert.equal((await read()).length,2)
  await tool.getByText('白虚线').click()
  await click(0,-4.5)
  assert.equal((await read())[1].markingType,'DASHED_WHITE')
  await key('Control+z')
  const marked=await read()
  assert.equal(marked[1].markingType,'SOLID_WHITE')
  await key('Control+z')
  assert.deepEqual(await read(),before)
  await key('Control+y')
  assert.deepEqual(await read(),marked)
  await key('Escape')
  await reopenRoads(page,1)
  assert.deepEqual(await read(),marked)
  assert.deepEqual(errors,[])
})

test('U20 U21 U23 U24 U25 U26 U27: urban viaduct ramps, divided street, signal and skyline',async t=>{
  const {page,errors}=await drawingFixture(t)
  page.on('console',msg=>{
    if(/Shader Error|INVALID_OPERATION|VALIDATE_STATUS false/.test(msg.text())) errors.push(msg.text())
  })
  await page.keyboard.press('v')
  await page.getByTitle('项目资源').click()
  await page.locator('.left-panel .panel-search input').fill('高架')
  for(const count of [2,4,6]){
    await page.getByLabel('样例主线车道数').selectOption(String(count))
    page.once('dialog',d=>d.accept())
    await page.locator('.asset-load-btn').filter({hasText:'中式高架'}).click()
    await page.waitForFunction(n=>road.segments.get('viaduct')?.profile.lanes.length===n,count)
    const result=await page.evaluate(async()=>{
      const {buildRoutes}=await import('/src/services/simulationRoutes.ts')
      const {validateRules,createValidationContext}=await import('/src/services/ruleValidation.ts')
      const {topology,rules:input}=rules.simulationInput(sim.odMatrix,sim.vehicleMix)
      const graph=buildRoutes(topology,input)
      const paths=[]
      for(const street of ['n_ext_s','n_ext_n']) for(const side of ['e','w']){
        for(const [from,to] of [['high_end_'+side,street],[street,'high_end_'+side]]){
          const path=graph.plan(from,to,'CAR',()=>true,()=>0)
          paths.push(typeof path==='string'?path:path.map(p=>topology.lanes[graph.lanes.get(p.laneId).bufferIndex].segmentId))
        }
      }
      const piers=world.getObjectByName('section:viaduct').children.filter(o=>o.name==='pier')
      const heads=world.getObjectByName('signal-lenses').userData.heads
      const light=input.ruleSets.find(r=>r.nodeId==='n1').trafficLight
      const approaches=['under_e','under_w'].map(arm=>
        [...rules.movements.junctions.get('n1').incoming.values()].filter(r=>r.lane.segmentId===arm)
          .sort((a,b)=>a.lane.index-b.lane.index).map(({lane,directions})=>[
            directions,heads.filter(h=>h.laneId===lane.id).map(h=>h.left),
            light.steps.filter(s=>s.greenLanes.includes(lane.id)).map(s=>s.movement),
            !!world.getObjectByName('arrow:n1:'+lane.id),
          ]))
      return {paths,approaches,piers:piers.map(o=>[o.position.x,o.position.z]),issues:validateRules(createValidationContext()).issues,
        forks:[...graph.cuts.values()].filter(j=>j?.transition).length,
        steps:input.ruleSets.find(r=>r.nodeId==='n1').trafficLight.steps.length,
        signs:['w','e'].every(side=>world.getObjectByName('section:high_'+side).getObjectByName('viaduct-exit')),
        caps:world.getObjectByName('section:viaduct').children.filter(o=>o.name==='pier-cap').length,
        sky:world.getObjectByName('sky').visible}
    })
    console.log('viaduct',count,'piers',result.piers.length,'paths',result.paths.length)
    assert.deepEqual(result.issues,[])
    assert.equal(result.forks,4)
    assert.equal(result.steps,4)
    for(const lanes of result.approaches) assert.deepEqual(lanes,
      ['STRAIGHT','STRAIGHT','LEFT','STRAIGHT','RIGHT'].map(d=>[[d],[d==='LEFT'],[d==='LEFT'?'LEFT':'THROUGH'],true]))
    assert.ok(result.sky && result.signs && result.caps===result.piers.length)
    assert.ok(result.piers.length>=12 && result.piers.every(([x,y])=>Math.abs(x)>18 && Math.abs(y)<.01))
    for(const [i,path] of result.paths.entries()) assert.ok(path.includes(['ramp_e_down','ramp_e_up','ramp_w_down','ramp_w_up'][i%4]))
  }
  await page.waitForFunction(()=>world.getObjectByName('buildings')?.count)
  const details=await page.evaluate(async()=>{
    const {createArrowTexture}=await import('/src/composables/decalTextures.ts')
    const directions=['LEFT','STRAIGHT','RIGHT','U_TURN']
    const shafts=[]
    for(let mask=1;mask<16;mask++){
      const arrow=createArrowTexture(directions.filter((_,i)=>mask&(1<<i)))
      const image=arrow.image.getContext('2d').getImageData(0,110,128,1).data
      let count=0
      for(let i=3;i<image.length;i+=4) if(image[i]>128 && !(image[i-4]>128)) count++
      shafts.push(count)
      arrow.dispose()
    }
    const group=world.getObjectByName('signal-lenses').parent
    const frame=group.children[0].geometry.attributes.position
    const feet=[]
    for(let i=0;i<frame.count;i++) if(frame.getY(i)<.01) feet.push([frame.getX(i),frame.getZ(i)])
    const points=world.children.find(o=>o.userData.segmentId==='under_e' && o.userData.markingKind==='WHITE_SOLID')
      .geometry.attributes.position
    const xs=[]
    for(let i=0;i<points.count;i++) if(points.getZ(i)<-3 && points.getZ(i)>-19) xs.push(points.getX(i))
    return {shafts,feet,xs}
  })
  assert.deepEqual(details.shafts,Array(15).fill(1))
  for(const [x,y] of [[25,-20.4],[-25,20.4],[-8.4,-25],[8.4,25]])
    assert.ok(details.feet.some(([u,v])=>Math.hypot(x-u,y-v)<.17))
  assert.equal(details.xs.length,16)
  assert.ok(details.xs.every(x=>Math.abs(x-25.9)<.001 || Math.abs(x-55.9)<.001))
  await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL('./.cache/overview.png',import.meta.url))})
  const drive=await page.evaluate(async()=>{
    const {getSimulationWorker}=await import('/src/workers/index.ts')
    const {DEFAULT_IDM,DEFAULT_MOBIL,MAX_VEHICLES,VEHICLE_BUFFER_STRIDE:stride,VEHICLE_BUFFER_OFFSETS:s}=
      await import('/src/types/simulation.ts')
    const worker=getSimulationWorker()
    const od={pairs:[{fromNodeId:'high_end_e',toNodeId:'n_ext_s',volumePerHour:0}]}
    const mix={ratios:[{type:'CAR',ratio:1}]}
    const {topology,rules:input}=JSON.parse(JSON.stringify(rules.simulationInput(od,mix)))
    const {buildRoutes}=await import('/src/services/simulationRoutes.ts')
    const graph=buildRoutes(topology,input)
    const cars=[['high_end_e','n_ext_s'],['n_ext_s','high_end_w']].map(([from,to])=>{
      const path=graph.plan(from,to,'CAR',()=>true,()=>0)
      const lane=graph.lanes.get(path[0].laneId)
      return {laneIndex:lane.bufferIndex,reverse:lane.reverse,type:'CAR',speed:10,progress:.15,toNodeId:to}
    })
    await worker.init(topology,input,od,DEFAULT_IDM,DEFAULT_MOBIL,mix,new ArrayBuffer(MAX_VEHICLES*stride*4),1972,cars)
    await worker.start()
    const visited=new Set()
    let arrived=0
    for(let i=0;i<2000;i++){
      const f=await worker.tick(.1)
      for(let j=0;j<f.vehicleCount;j++) visited.add(topology.lanes[f.vehicleData[j*stride+s.laneIndex]].segmentId)
      arrived=f.stats.completedVehicles
      if(!f.vehicleCount) break
    }
    await worker.reset()
    const turns=[]
    for(const side of ['e','w']) for(const right of [false,true]){
      const toNodeId='n_ext_'+((side==='e')===right?'n':'s')
      const path=graph.plan('high_end_'+side,toNodeId,'CAR',()=>true,()=>0)
      const start=graph.lanes.get(path[0].laneId)
      await worker.init(topology,input,od,DEFAULT_IDM,DEFAULT_MOBIL,mix,new ArrayBuffer(MAX_VEHICLES*stride*4),1972,
        [{laneIndex:start.bufferIndex,reverse:start.reverse,type:'CAR',speed:10,progress:.15,toNodeId}])
      await worker.start()
      let approach,completed=0
      const frames=[]
      for(let i=0;i<1800;i++){
        const f=await worker.tick(.1), data=f.vehicleData
        if(!f.vehicleCount){completed=f.stats.completedVehicles;break}
        const lane=topology.lanes[data[s.laneIndex]]
        if(lane.segmentId==='under_'+side) approach=lane.index-3+1
        if(right && data[s.guided] && Math.abs(data[s.headX])<=25.01 && Math.abs(data[s.headY])<=25.01)
          frames.push([data[s.headX],data[s.headY],data[s.heading]])
      }
      await worker.reset()
      turns.push({side,right,approach,completed,frames})
    }
    return {visited:[...visited],arrived,turns}
  })
  assert.ok(drive.visited.includes('ramp_e_down') && drive.visited.includes('ramp_w_up'),JSON.stringify(drive))
  assert.equal(drive.arrived,2)
  for(const {side,right,approach,completed,frames} of drive.turns){
    assert.equal(completed,1)
    assert.equal(approach,right?5:3)
    if(!right) continue
    const angles=frames.slice(1).map(([,,a],i)=>a-frames[i][2]).map(a=>Math.atan2(Math.sin(a),Math.cos(a)))
    const steps=frames.slice(1).map(([x,y],i)=>Math.hypot(x-frames[i][0],y-frames[i][1]))
    console.log('U24',side,'frames',frames.length,'peak degrees',Math.max(...angles)*180/Math.PI,'peak metres',Math.max(...steps))
    assert.ok(angles.filter(a=>a>.01).length>=24)
    assert.ok(Math.min(...angles)>-.001 && Math.max(...angles)<.075)
    assert.ok(Math.abs(angles.reduce((a,b)=>a+b,0)-Math.PI/2)<.08)
    assert.ok(Math.max(...steps)<.42)
  }
  await page.getByLabel('显示网格').uncheck()
  for(const [name,pos,target] of [
    ['viaduct',[480,55,76],[319,3,0]],['underpass',[53,6,-11.25],[21,1,-11.25]],['skyline',[-493,11,7],[-405,11,6]],
    ['widen',[115,6,-12],[66,1,-12]],['approach',[41,7,-11.25],[27,0,-11.25]],
    ['combined',[-4.5,10,-40],[-4.5,0,-28]],['queue',[70,6,-11.25],[30,0,-11.25]],
  ]){
    await page.evaluate(([p,q])=>{viewCamera.position.set(...p);viewCamera.lookAt(...q)},[pos,target])
    await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL('./.cache/'+name+'.png',import.meta.url))})
  }
  assert.deepEqual(errors,[])
})

test('U19: textured ground continues beyond the old board when the grid is off', async t => {
  const {page,key,errors} = await drawingFixture(t)
  await key('v')
  const sample = height => page.evaluate(h=>new Promise(resolve=>{
    viewCamera.position.set(12000,h,-16000)
    viewCamera.lookAt(12000,0,-16000)
    const previous=world.onAfterRender
    world.onAfterRender=renderer=>{
      world.onAfterRender=previous
      const gl=renderer.getContext(), n=192
      const data=new Uint8Array(n*n*4)
      gl.readPixels((gl.drawingBufferWidth-n)>>1,(gl.drawingBufferHeight-n)>>1,n,n,gl.RGBA,gl.UNSIGNED_BYTE,data)
      const blue=new Set()
      let total=0
      for(let i=2;i<data.length;i+=4){
        blue.add(data[i])
        total+=data[i]
      }
      resolve({tones:blue.size,mean:total/(n*n)})
    }
  }),height)
  const grid = await sample(150)
  await key('F7')
  const bare = await sample(150)
  assert.ok(grid.mean>bare.mean+.5)
  for (const patch of [bare,await sample(2000)]) {
    assert.ok(patch.tones>=6 && patch.mean>55,JSON.stringify(patch))
  }
  await page.getByLabel('显示网格').check()
  assert.deepEqual(await sample(150),grid)
  assert.deepEqual(errors,[])
})

test('R02: grid toggles after zoom and no secondary snap near a road or node', async t => {
  const {page, move, click, key, snap, end, segments, errors} = await drawingFixture(t)
  await click(-70, 0)
  await click(70, 0)
  await segments(1)
  await key('Escape')
  await page.mouse.wheel(0, -100)
  await page.waitForTimeout(120)
  await move(10, 30)
  assert.match(await snap(), /网格/)
  await key('F5')
  assert.match(await snap(), /地面落点/)
  await key('F5')
  await key('F7')
  assert.equal(await page.evaluate(() => world.getObjectByName('ground').material.uniforms.showGrid.value), false)
  await key('F7')
  await key('F6')
  await click(70, 1)
  await move(70, 45)
  assert.deepEqual(await end(), {x:70, y:45})
  await click(70, 45)
  await segments(2)
  assert.equal(await page.evaluate(() => road.nodes.size), 4)
  assert.deepEqual(await page.evaluate(() => [...road.segments.values()].at(-1).centerLine),
    [{x:70, y:1}, {x:70, y:45}])
  await key('Escape')
  await key('F6')
  await click(0, 45)
  await page.keyboard.down('Alt')
  await move(0, 1.4)
  const free = await end()
  assert.ok(free.y > 0 && free.y < 2)
  await click(0, 1.4)
  await page.keyboard.up('Alt')
  await segments(3)
  assert.deepEqual(await page.evaluate(() => [...road.segments.values()].at(-1).centerLine.at(-1)), free)
  assert.equal(await page.evaluate(() => road.nodes.size), 6)
  assert.deepEqual(errors, [])
})

test('R02: modifier keys update a stationary preview and committed endpoints match', async t => {
  const {page, click, move, end, snap, segments} = await drawingFixture(t)
  await click(0, 0)
  await move(80, 10)
  const free = await end()
  await page.keyboard.down('Shift')
  assert.match(await snap(), /15°/)
  const constrained = await end()
  assert.notDeepEqual(constrained, free)
  await page.keyboard.up('Shift')
  assert.deepEqual(await end(), free)
  await page.keyboard.down('Alt')
  assert.match(await snap(), /地面落点/)
  await page.keyboard.up('Alt')
  await page.keyboard.down('Control')
  assert.match(await snap(), /地面落点/)
  await page.keyboard.up('Control')
  await page.keyboard.down('Shift')
  await click(80, 10)
  await page.keyboard.up('Shift')
  await segments(1)
  assert.deepEqual(await page.evaluate(() => [...road.segments.values()][0].centerLine.at(-1)), constrained)
})

test('R01: camera gestures preserve a draft, blur and mode switch discard it', async t => {
  const {page, click, move, key, state, errors} = await drawingFixture(t)
  await click(-60, 0)
  await move(10, 0)
  for (const button of ['middle', 'right']) {
    await page.mouse.down({button})
    await move(30, 15)
    await page.mouse.up({button})
    assert.notEqual(await state(), 'IDLE')
    await move(10, 0)
  }
  await key('c')
  assert.equal(await state(), 'IDLE')
  assert.equal(await page.evaluate(() => !!world.getObjectByName('road-preview')), false)
  await key('c')
  await key('c')
  await click(-60, 0)
  await move(0, 0)
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  assert.equal(await state(), 'IDLE')
  assert.equal(await page.evaluate(() => road.nodes.size), 0)
  assert.deepEqual(errors, [])
})

test('R01/R02: endpoint inherits the actual profile, preview and built surface match', async t => {
  const {page, click, move, key, end, segments, snap, errors} = await drawingFixture(t)
  await page.evaluate(() => editor.setActiveProfile('arterial-4lane-bus'))
  await click(-70, 0)
  await click(0, 0)
  await segments(1)
  await key('Escape')
  await page.evaluate(() => editor.setActiveProfile('default-2lane'))
  await click(0, 0)
  await move(70, 2)
  await page.keyboard.down('Shift')
  assert.match(await snap(), /平行/)
  const endpoint = await end()
  const width = preview => page.evaluate(preview => {
    const mesh = preview ? world.getObjectByName('road-preview').children[0] :
      world.children.find(obj => obj.userData.segmentId === [...road.segments.keys()].at(-1))
    const pos = mesh.geometry.getAttribute('position')
    const zs = Array.from({length: pos.count}, (_,i) => pos.getZ(i))
    return Math.max(...zs) - Math.min(...zs)
  }, preview)
  assert.ok(Math.abs(await width(true) - 19.5) < 0.001)
  const metrics = await page.locator('.hud-metrics').innerText()
  assert.match(metrics, /宽 19\.5m/)
  assert.match(metrics, /方向 0°.*最小夹角 180°/)
  assert.ok(metrics.startsWith(endpoint.x.toFixed(1) + 'm'))
  await click(70, 2)
  await page.keyboard.up('Shift')
  await segments(2)
  assert.equal(await page.evaluate(() => road.nodes.size), 3)
  assert.deepEqual(await page.evaluate(() => [...road.segments.values()][1].centerLine.at(-1)), endpoint)
  assert.ok(Math.abs(await width(false) - 19.5) < 0.001)
  assert.equal(await page.evaluate(() => editor.activeProfileId), 'default-2lane')
  assert.deepEqual(errors, [])
})

test('R02: selected source and signed parallel offset, validation, undo and redo', async t => {
  const {page, click, key, segments, errors} = await drawingFixture(t)
  await click(-70, 0)
  await click(70, 0)
  await segments(1)
  await key('v')
  await click(0, 0)
  await key('p')
  const input = page.locator('.parallel-offset input')
  assert.equal(await input.inputValue(), '10')
  await input.focus()
  await key('d')
  assert.equal(await page.evaluate(() => editor.activeTool), 'PARALLEL_ROAD')
  await input.fill('2')
  await input.press('Enter')
  await page.getByText(/中心线间距至少/).first().waitFor()
  assert.equal(await page.evaluate(() => road.segments.size), 1)
  await input.fill('-18')
  await page.locator('.parallel-offset button').click()
  await segments(2)
  const lines = () => page.evaluate(() => [...road.segments.values()].map(s => s.centerLine))
  const [base, parallel] = await lines()
  assert.deepEqual(parallel, base.map(({x,y}) => ({x, y: y-18})))
  await key('Control+z')
  await segments(1)
  await key('Control+y')
  await segments(2)
  assert.deepEqual(await lines(), [base,parallel])
  await input.fill('23')
  await click(0, 0)
  await segments(3)
  assert.deepEqual((await lines())[2], base.map(({x,y}) => ({x, y: y+23})))
  assert.deepEqual(errors, [])
})

async function junctions(page) {
  return page.evaluate(() => [...road.nodes.values()]
    .filter(n => n.connectedSegmentIds.length > 2)
    .map(n => {
      const arms = n.connectedSegmentIds
      const aligned = arms.every(id => {
        const s = road.getSegment(id)
        if (!s || (s.startNodeId !== n.id && s.endNodeId !== n.id)) return false
        const p = s.startNodeId === n.id ? s.centerLine[0] : s.centerLine.at(-1)
        return Math.hypot(p.x - n.position.x, p.y - n.position.y) < 1e-6
      })
      return { id: n.id, x: n.position.x, y: n.position.y, arms: [...arms].sort(),
        aligned, polygon: n.polygonVertices }
    }).sort((a, b) => a.x - b.x))
}

test('R03: Y junction then reverse T at a dead end, each with a single shared node', async t => {
  const {page, click, key, segments, errors} = await drawingFixture(t)
  await key('q')
  for (const [i, [x,y]] of [[-65,-40],[65,-40],[0,45]].entries()) {
    await click(0, 0)
    await click(x, y)
    await segments(i+1)
  }
  const [y] = await junctions(page)
  assert.equal(y.arms.length, 3)
  assert.ok(y.aligned && y.polygon.length >= 3)
  await click(-65, 45)
  await click(65, 45)
  await segments(5)
  const hubs = await junctions(page)
  assert.equal(hubs.length, 2)
  assert.ok(hubs.every(h => h.arms.length === 3 && h.aligned && h.polygon.length >= 3))
  assert.equal(await page.evaluate(() => road.nodes.size), 6)
  assert.deepEqual(errors, [])
})

test('R03: crossing an existing junction reuses it, seventh arm is blocked before commit', async t => {
  const {page, click, move, key, segments, errors} = await drawingFixture(t)
  await key('q')
  await click(-75, 0)
  await click(75, 0)
  await segments(1)
  await click(0, -60)
  await click(0, 60)
  await segments(4)
  const [four] = await junctions(page)
  await click(-50, -50)
  await click(50, 50)
  await segments(6)
  const hubs = await junctions(page)
  assert.equal(hubs.length, 1)
  assert.equal(hubs[0].id, four.id)
  assert.ok(hubs[0].aligned && hubs[0].polygon.length >= 3)
  assert.equal(hubs[0].arms.length, 6)
  await click(-45, 60)
  await move(0, 0)
  assert.match(await page.locator('.draw-hud').innerText(), /路口过于复杂/)
  await click(0, 0)
  await key('Escape')
  assert.deepEqual(await junctions(page), hubs)
  assert.equal(await page.evaluate(() => road.nodes.size), 7)
  await move(0, 0)
  assert.match(await page.locator('.draw-hud').innerText(), /路口过于复杂/)
  await click(0, 0)
  assert.equal(await page.evaluate(() => road.drawingContext.state), 'IDLE')
  await click(-60, 45)
  await move(60, -45)
  assert.match(await page.locator('.draw-hud').innerText(), /路口过于复杂/)
  await key('Escape')
  await key('Control+z')
  await segments(4)
  assert.deepEqual(await junctions(page), [four])
  await key('Control+y')
  await segments(6)
  assert.deepEqual(await junctions(page), hubs)
  assert.deepEqual(errors, [])
})

test('R03: two intersections in one gesture, undo, redo and reload preserve both hubs', async t => {
  const {page, click, key, segments, errors} = await drawingFixture(t)
  await key('q')
  for (const [i, x] of [35, -35].entries()) {
    await click(x, -55)
    await click(x, 55)
    await segments(i+1)
  }
  await click(-80, -20)
  await click(80, 20)
  await segments(7)
  const hubs = await junctions(page)
  assert.equal(hubs.length, 2)
  assert.ok(hubs.every(h => h.arms.length === 4 && h.aligned && h.polygon.length >= 3))
  assert.equal(await page.evaluate(() => road.nodes.size), 8)
  await key('Control+z')
  await segments(2)
  assert.deepEqual(await junctions(page), [])
  await key('Control+y')
  await segments(7)
  assert.deepEqual(await junctions(page), hubs)
  const saved = page.waitForResponse(r => r.request().method() === 'PUT')
  await key('Control+s')
  await saved
  await page.reload()
  await page.waitForFunction(() => window.road?.segments.size === 7)
  assert.deepEqual(await junctions(page), hubs)
  assert.deepEqual(errors, [])
})

test('R03: crossing near an end rejects a 4m split and allows correction to 5m', async t => {
  const {page, click, move, key, segments, errors} = await drawingFixture(t)
  await key('q')
  await click(0, 0)
  await click(90, 0)
  await segments(1)
  await click(4, -50)
  await move(4, 50)
  assert.match(await page.locator('.hud-reason').innerText(), /5m/)
  await click(4, 50)
  await page.locator('.hud-reason').filter({hasText: /5m/}).waitFor()
  assert.deepEqual(await page.evaluate(() => [road.nodes.size, road.segments.size]), [2, 1])
  await click(6, 50)
  await segments(4)
  const [hub] = await junctions(page)
  assert.ok(hub.aligned && hub.arms.length === 4)
  assert.ok(Math.abs(hub.x - 5) < 1e-6)
  assert.deepEqual(errors, [])
})

async function shapes(page) {
  return page.evaluate(() => [...road.segments.values()].map(
    ({id, centerLine, length, controlPoint, startNodeId, endNodeId}) =>
      ({id, centerLine, length, controlPoint, startNodeId, endNodeId})))
}

async function reopenRoads(page, count) {
  const saved = page.waitForResponse(r => r.request().method() === 'PUT')
  await page.keyboard.press('Control+s')
  await saved
  await page.waitForFunction(() => !projectStore.isDirty)
  await page.reload()
  await page.waitForFunction(n => window.project && window.road?.segments.size === n, count)
}

test('G01 F04: bridge isolated until a ramp joins both hosts, replay and reopen', async t => {
  const {page, click, key, segments, errors, move, snap} = await drawingFixture(t)
  await key('q')
  await click(-85, 0)
  await click(85, 0)
  await segments(1)
  await page.evaluate(() => rules.setLaneRestriction({
    laneId: [...road.lanes.keys()][0], speedLimit: 30, markingType: 'DASHED_WHITE',
    allowedVehicleTypes: ['CAR'], allowLeftChange: true, allowRightChange: true, isBusOnly: false,
  }))
  const original = await sectionState(page)
  await bridge10(key)
  await move(85, 0)
  assert.doesNotMatch(await snap(), /节点|接入/)
  await click(65, -60)
  await move(65, 0)
  assert.doesNotMatch(await snap(), /节点|接入/)
  await move(65, 50)
  assert.match(await page.locator('.hud-metrics').innerText(), /跨层不连通，最小高差 10.00m/)
  await click(65, 50)
  await segments(2)
  const separate = await sectionState(page)
  assert.equal(separate.nodes.length, 4)
  assert.ok(separate.nodes.every(n => n.connectedSegmentIds.length === 1))
  assert.ok(separate.segments.some(s => s.elevation.startZ === 10 && s.elevation.endZ === 10))
  assert.deepEqual(separate.segments.find(s => s.id === original.segments[0].id), original.segments[0])
  assert.deepEqual(separate.rules, original.rules)
  const a = original.segments[0].startNodeId
  const b = separate.segments.find(s => s.elevation.startZ === 10).endNodeId
  assert.equal(reachable(separate, a, b), false)
  assert.equal(reachable(separate, b, a), false)

  await key('F1')
  await click(-65, 0)
  await bridge10(key)
  await move(65, -30)
  assert.match(await snap(), /接入/)
  await click(65, -30)
  await segments(5)
  const joined = await sectionState(page)
  const ramp = joined.segments.find(s => s.elevation.startZ === 0 && s.elevation.endZ === 10)
  assert.ok(ramp)
  const hubs = joined.nodes.filter(n => n.connectedSegmentIds.length > 1)
  assert.equal(hubs.length, 2)
  assert.ok(hubs.every(n => n.connectedSegmentIds.length === 3 && n.connectedSegmentIds.includes(ramp.id)))
  for (const s of joined.segments) {
    assert.equal(s.elevation.startZ, joined.nodes.find(n => n.id === s.startNodeId).elevation)
    assert.equal(s.elevation.endZ, joined.nodes.find(n => n.id === s.endNodeId).elevation)
  }
  assert.ok(reachable(joined, a, b) && reachable(joined, b, a))
  assert.equal(reachable(joined, a, b, ramp.id), false)
  assert.equal(reachable(joined, b, a, ramp.id), false)
  assert.deepEqual(await page.evaluate(() => [...rules.laneRestrictions.values()].map(r =>
    [r.speedLimit, road.getSegment(road.lanes.get(r.laneId).segmentId).elevation.mode])), [[30,'GROUND'],[30,'GROUND']])
  for (const [action, expected] of [['z',separate],['z',original],['y',separate],['y',joined]]) {
    await key('Control+' + action)
    await segments(expected.segments.length)
    assert.deepEqual(await sectionState(page), expected)
  }
  await reopenRoads(page, 5)
  assert.deepEqual(await sectionState(page), joined)
  assert.deepEqual(errors, [])
})

test('G01: tunnel and low clearance stay separate even in Anarchy, same level connects', async t => {
  const {page, click, key, move, segments, errors} = await drawingFixture(t)
  await key('q')
  await key('F3')
  await click(0, -55)
  await click(0, 55)
  await segments(1)
  await key('F1')
  await key('Control+Shift+a')
  await click(-70, 0)
  await move(70, 0)
  assert.match(await page.locator('.hud-metrics').innerText(), /最小高差 2.00m，请核对净空/)
  await click(70, 0)
  await segments(2)
  const isolated = await sectionState(page)
  assert.deepEqual(isolated.nodes.map(n => n.elevation).sort(), [-2,-2,0,0])
  assert.ok(isolated.nodes.every(n => n.connectedSegmentIds.length === 1))
  await reopenRoads(page, 2)
  assert.deepEqual(await sectionState(page), isolated)
  await key('d')
  await click(35, -45)
  await click(35, 45)
  await segments(5)
  const [hub] = await junctions(page)
  assert.equal(hub.arms.length, 4)
  assert.ok(hub.aligned)
  assert.deepEqual(errors, [])
})

test('G02 D05: 100 m climb, preview, markings, Worker vehicle and reload', async t => {
  const {page, click, key, move, segments, errors} = await drawingFixture(t)
  const workerHeights = await page.evaluate(async () => {
    const {getGeometryWorker} = await import('/src/workers/index.ts')
    const mesh = await getGeometryWorker().buildRoadMesh([{x:0,y:0},{x:25,y:0},{x:100,y:0}],5,{startZ:0,endZ:4})
    return [1,7,13].map(i => mesh.positions[i])
  })
  assert.deepEqual(workerHeights, [0,1,4])
  await click(-50, 0)
  await key('Control+Shift+a')
  for (let i = 0; i < 4; i++) await key('PageUp')
  await move(50, 0)
  const heights = preview => page.evaluate(preview => {
    const objects = preview ? world.getObjectByName('road-preview').children : world.children
    const surface = objects.find(o => o.isMesh && (preview || (o.userData.segmentId && !o.userData.isRoadMarking)))
    const line = objects.find(o => preview ? o.isLine : o.userData.isRoadMarking)
    function sample(object) {
      const p = object.geometry.attributes.position
      const a = p.getY(0), b = p.getY(object.isLine ? 1 : 2)
      return [a, (a+b)/2, b].map(y => Number(y.toFixed(3)))
    }
    return [sample(surface), sample(line)]
  }, preview)
  const before = await heights(true)
  await click(50, 0)
  await segments(1)
  await key('Escape')
  const after = await heights(false)
  await page.evaluate(() => {
    const [fromNodeId, toNodeId] = road.nodes.keys()
    sim.setODMatrix({ pairs: [{ fromNodeId, toNodeId, volumePerHour: 1e10 }] })
  })
  const control = i => page.locator('.controls .ctrl-btn').nth(i).click()
  await control(0)
  await page.waitForFunction(() => window.carMesh?.count && window.carX >= -5)
  const contacts = await page.evaluate(() => {
    const tires = world.getObjectByName('wheels-CAR')
    const m = tires.instanceMatrix.array
    const p = tires.geometry.attributes.position
    const errors = []
    for (let i = 0; i < p.count; i++) {
      if (p.getY(i) > -.69999) continue
      const x = m[0]*p.getX(i) + m[4]*p.getY(i) + m[8]*p.getZ(i) + m[12]
      const y = m[1]*p.getX(i) + m[5]*p.getY(i) + m[9]*p.getZ(i) + m[13]
      errors.push(Math.abs(y - (x+50)*.04))
    }
    return [tires.count, errors.length, Math.max(...errors), m[9] / m[8]]
  })
  await control(2)
  await page.waitForFunction(() => sim.state === 'IDLE')
  assert.deepEqual(before, [[.15,2.15,4.15],[.16,2.16,4.16]])
  assert.deepEqual(after, [[0,2,4],[.03,2.03,4.03]])
  assert.ok(contacts[0] > 0 && contacts[1] >= 4 && contacts[2] < 1e-5 && Math.abs(contacts[3] - .04) < 1e-6, String(contacts))
  await reopenRoads(page, 1)
  await page.waitForFunction(() => world.children.some(o => o.userData.isRoadMarking))
  assert.deepEqual(await heights(false), after)
  await page.evaluate(() => {
    const [toNodeId, fromNodeId] = road.nodes.keys()
    sim.setODMatrix({pairs:[{ fromNodeId, toNodeId, volumePerHour:1e10 }]})
  })
  await control(0)
  await page.waitForFunction(() => window.carMesh?.count > 0 && window.carX < 45)
  const reverse = await page.evaluate(() => [...carMesh.instanceMatrix.array.slice(0,16)])
  assert.ok(reverse[8] < 0 && reverse[9] < 0 && reverse[12] > 0)
  await control(2)
  await page.waitForFunction(() => sim.state === 'IDLE')
  assert.equal(await page.evaluate(() => world.getObjectByName('wheels-CAR').count), 0)
  assert.deepEqual(errors, [])
})

test('G02: continuous grades, curve, marking texture, history and reload', async t => {
  const {page, click, key, move, segments, errors} = await drawingFixture(t)
  await click(-90, 0)
  await key('F2')
  await click(0, 0)
  await segments(1)
  await key('F1')
  await move(90, 0)
  assert.match(await page.locator('.hud-metrics').innerText(), /地面 5.0%/)
  await click(90, 0)
  await segments(2)
  await key('Escape')
  await key('c')
  await click(-80, 40)
  await key('F3')
  await click(80, 40)
  await move(-55, 15)
  const preview = await page.evaluate(() => {
    const p = world.getObjectByName('road-preview').children[0].geometry.attributes.position
    return Array.from({length:p.count/2}, (_,i) => p.getY(i*2) - .15)
  })
  await click(-55, 15)
  await segments(3)
  await key('Escape')
  const state = await sectionState(page)
  const curve = state.segments.find(s => s.isCurved)
  assert.ok(curve && curve.elevation.endZ === -2 && preview.length > 3)
  assert.deepEqual(state.nodes.map(n => n.elevation).sort(), [-2,0,0,0,4.5])
  assert.equal(state.nodes.find(n => n.elevation === 4.5).connectedSegmentIds.length, 2)
  for (const [action, count] of [['z',2],['z',1],['y',2],['y',3]]) {
    await key('Control+' + action)
    await segments(count)
    await checkRenderedPaths(page)
  }
  assert.deepEqual(await sectionState(page), state)
  await page.evaluate(id => rules.setLaneRestriction({
    laneId: id + ':lane:0', speedLimit: 40, markingType: 'DASHED_WHITE',
    allowedVehicleTypes: ['CAR'], allowLeftChange: true, allowRightChange: true, isBusOnly: false,
  }), curve.id)
  const checkCurve = async () => {
    await checkRenderedPaths(page)
    const decal = await page.evaluate(id => {
      const mesh = world.children.find(o => o.name.startsWith('marking:' + id + ':'))
      const p = mesh.geometry.attributes.position
      return Array.from({length:p.count/2}, (_,i) => p.getY(i*2) - .05)
    }, curve.id)
    assert.equal(decal.length, preview.length)
    assert.ok(decal.every((z,i) => Math.abs(z-preview[i]) < 1e-5))
  }
  await checkCurve()
  await reopenRoads(page,3)
  await checkCurve()
  // Drive the curved descent after reload. Compare the rendered wheel plane to
  // the lane position between actual road edges, independent of vertex spacing.
  await page.evaluate(({fromNodeId,toNodeId}) => {
    sim.setODMatrix({pairs:[{fromNodeId,toNodeId,volumePerHour:1e10}]})
  }, {fromNodeId:curve.startNodeId, toNodeId:curve.endNodeId})
  const controls = page.locator('.controls .ctrl-btn')
  await controls.nth(0).click()
  await page.waitForFunction(() => window.carMesh?.count && window.carX > -50)
  const error = await page.evaluate(id => {
    const p = world.children.find(o => o.userData.segmentId === id && !o.userData.isRoadMarking).geometry.attributes.position
    const m = world.getObjectByName('wheels-CAR').instanceMatrix.array
    const x = m[12] - .7*m[4], y = m[14] - .7*m[6], z = m[13] - .7*m[5]
    // Default 10 m profile, first lane is 1.75 m towards the positive (right) edge.
    const lane = i => ['getX','getZ','getY'].map(f => .675*p[f](i) + .325*p[f](i+1))
    let best = Infinity
    for (let i = 2; i < p.count; i += 2) {
      const [a,b,c] = lane(i-2), [u,v,w] = lane(i)
      const t = Math.min(1,Math.max(0,((x-a)*(u-a)+(y-b)*(v-b))/((u-a)**2+(v-b)**2)))
      best = Math.min(best,Math.hypot(x-a-t*(u-a), y-b-t*(v-b), z-c-t*(w-c)))
    }
    return best
  }, curve.id)
  assert.ok(error < 1e-5, String(error))
  await controls.nth(2).click()
  await page.waitForFunction(() => sim.state === 'IDLE')
  assert.deepEqual(errors, [])
})

test('G02: property edits rebuild both sides of a summit and reject an excessive grade', async t => {
  const {page, click, key, segments, errors} = await drawingFixture(t)
  await click(-80,0)
  await click(0,0)
  await segments(1)
  await click(60,0)
  await segments(2)
  await key('v')
  await click(-40,0)
  const input = page.locator('.prop-row').filter({hasText:'终点高程'}).locator('input')
  const change = async z => {
    await input.fill(String(z))
    await input.press('Tab')
  }
  const summit = () => page.evaluate(() => [...road.nodes.values()].find(n => n.connectedSegmentIds.length === 2).elevation)
  await change(3)
  assert.equal(await summit(),3)
  await checkRenderedPaths(page)
  await change(4)
  await page.locator('[role=alert]').filter({hasText:'坡度超限'}).waitFor()
  assert.equal(await input.inputValue(), '3')
  assert.equal(await summit(),3)
  await page.locator(':focus').evaluateAll(els => els.forEach(el => el.blur()))
  await key('Control+z')
  assert.equal(await summit(),0)
  await key('Control+y')
  assert.equal(await summit(),3)
  await reopenRoads(page,2)
  await checkRenderedPaths(page)
  assert.equal(await summit(),3)
  assert.deepEqual(errors, [])
})

test('G02: slope limits and reversible exception refresh a stationary preview', async t => {
  const {page, click, key, move, segments, errors} = await drawingFixture(t)
  await key('q')
  await click(-30,0)
  const color = () => page.evaluate(() => world.getObjectByName('road-preview').children[0].material.color.getHexString())
  for (const [mode,limit,x] of [['F2',8,10],['F3',6,-5],['F1',5,-15]]) {
    await key(mode)
    if (mode === 'F1') await key('PageUp')
    await move(x,0)
    assert.equal(await color(), 'cc3333')
    assert.match(await page.locator('.hud-reason').innerText(), new RegExp('> ' + limit + '%'))
    await click(x,0)
    assert.deepEqual(await page.evaluate(() => [road.segments.size, editor.historyLength]), [0,0])
  }
  await move(-10,0)
  assert.equal(await color(), 'e5ac28')
  await move(0,0)
  assert.equal(await color(), '28a867')
  await move(-15,0)
  for (const expected of ['28a867','cc3333','28a867']) {
    await key('Control+Shift+a')
    assert.equal(await color(), expected)
  }
  await click(-15,0)
  await segments(1)
  assert.deepEqual(await page.evaluate(() => [...road.segments.values()][0].elevation), {mode:'ANARCHY', startZ:0, endZ:1})
  await checkRenderedPaths(page)
  assert.deepEqual(errors, [])
})

test('R04: drawing modes remain visible and clickable at laptop widths', async t => {
  const {page, errors} = await drawingFixture(t)
  for (const width of [1510, 1280]) {
    await page.setViewportSize({width, height: 850})
    const hidden = await page.locator('.top-toolbar button, .snap-toggle').evaluateAll(els =>
      els.filter(el => {
        const box = el.getBoundingClientRect()
        return box.right > innerWidth || box.left < 0 || box.top < 0
      }).map(el => el.title))
    assert.deepEqual(hidden, [])
    for (const [text, mode] of [['曲线','CURVE'],['自由','FREE'],['直线','STRAIGHT']]) {
      await page.locator('.draw-mode-btn').filter({hasText: text}).click()
      assert.equal(await page.evaluate(() => road.drawingContext.mode), mode)
    }
  }
  assert.deepEqual(errors, [])
})

test('R04: fixed curve endpoints, preview length, cancellation and continuous drawing', async t => {
  const {page, click, move, key, segments, end, errors} = await drawingFixture(t)
  await key('c')
  await click(-80, 0)
  await click(0, 0)
  await move(-40, 60)
  assert.deepEqual(await end(), {x:0, y:0})
  assert.deepEqual(await page.evaluate(() => road.drawingContext.controlPoint), {x:-40,y:60})
  await move(-40.3, 59.65)
  await page.keyboard.down('Alt')
  const raw = await page.evaluate(() => road.drawingContext.controlPoint)
  assert.ok(Math.abs(raw.x + 40.3) < 0.01)
  await page.keyboard.up('Alt')
  assert.deepEqual(await page.evaluate(() => road.drawingContext.controlPoint), {x:-40,y:60})
  assert.deepEqual(await end(), {x:0,y:0})
  await key('Escape')
  assert.equal(await page.evaluate(() => road.nodes.size), 0)
  assert.equal(await page.evaluate(() => !!world.getObjectByName('road-preview')), false)
  await click(-80, 0)
  await click(0, 0)
  await move(-40, 60)
  const metrics = await page.locator('.hud-metrics').innerText()
  await click(-40, 60)
  await segments(1)
  const [curve] = await shapes(page)
  assert.ok(curve.length > 95 && metrics.startsWith(curve.length.toFixed(1) + 'm'))
  await click(80, 0)
  await click(40, -60)
  await segments(2)
  assert.equal((await shapes(page))[1].startNodeId, curve.endNodeId)
  await click(70, 55)
  await click(65, 50, 'right')
  assert.equal(await page.evaluate(() => road.nodes.size), 3)
  assert.deepEqual(errors, [])
})

test('U32: reshape a sampled freehand road without losing its bends or lane rules',async t=>{
  const {page,move,click,key,segments,errors}=await drawingFixture(t)
  await page.evaluate(()=>editor.setActiveProfile('main-4lane'))
  await key('c')
  await key('c')
  await move(-80,0)
  await page.mouse.down()
  await move(-40,15)
  await move(40,15)
  await move(80,0)
  await page.mouse.up()
  await segments(1)
  await key('r')
  await click(-25,19.5)
  await click(25,19.5)
  const rulesNow=()=>page.evaluate(()=>[...rules.laneRestrictions.values()])
  const before=await rulesNow()
  assert.equal(before[0].markingRanges.length,1)
  await key('e')
  await click(20,15)
  await page.locator('.curve-handle').hover()
  await page.mouse.down()
  await move(0,35)
  await page.mouse.up()
  await page.waitForFunction(()=>[...road.segments.values()][0].centerLine.some(p=>p.y>30))
  const [edited]=await shapes(page)
  assert.ok(edited.centerLine.some(p=>Math.abs(p.x+40)<1 && p.y>25))
  assert.deepEqual(await rulesNow(),before)
  await reopenRoads(page,1)
  assert.deepEqual(await shapes(page),[edited])
  assert.deepEqual(await rulesNow(),before)
  assert.deepEqual(errors,[])
})

test('U32: bend a straight road in edit mode, then adjust a split piece in select mode',async t=>{
  const {page,click,key,move,segments,errors}=await drawingFixture(t)
  await key('q')
  await click(-80,0)
  await click(80,0)
  await segments(1)
  const original=await shapes(page)
  const drag=async(x,y,cancel=false)=>{
    const handle=page.locator('.curve-handle')
    await handle.hover()
    await page.mouse.down()
    await move(x,y)
    if (cancel) await key('Escape')
    await page.mouse.up()
  }
  await key('e')
  await click(20,0)
  await drag(0,40,true)
  assert.deepEqual(await shapes(page),original)
  await drag(0,40)
  await page.waitForFunction(()=>[...road.segments.values()][0].controlPoint?.y===40)
  const edited=await shapes(page)
  assert.deepEqual(edited[0].centerLine[16],{x:0,y:20})
  await key('Control+z')
  assert.deepEqual(await shapes(page),original)
  await key('Control+y')
  assert.deepEqual(await shapes(page),edited)
  await reopenRoads(page,1)
  await key('d')
  await click(0,20)
  await click(0,65)
  await segments(3)
  const split=await shapes(page)
  const left=split.find(s=>s.startNodeId===original[0].startNodeId)
  await key('v')
  await click(-40,15)
  await drag(-40,-5)
  await page.waitForFunction(id=>road.getSegment(id).centerLine.some(p=>p.y<0),left.id)
  const result=await shapes(page)
  const bent=result.find(s=>s.id===left.id)
  assert.deepEqual([bent.centerLine[0],bent.centerLine.at(-1)],[left.centerLine[0],left.centerLine.at(-1)])
  assert.ok((await junctions(page))[0].aligned)
  await key('Control+z')
  assert.deepEqual(await shapes(page),split)
  await key('Control+y')
  await reopenRoads(page,3)
  assert.deepEqual(await shapes(page),result)
  assert.deepEqual(errors,[])
})

test('R04: drag control after reload, cancel, undo, redo and split the edited curve', async t => {
  const {page, click, move, key, segments, errors} = await drawingFixture(t)
  await key('c')
  await click(-70, 0)
  await click(70, 0)
  await click(0, 60)
  await segments(1)
  await key('v')
  const original = await shapes(page)
  await reopenRoads(page, 1)
  assert.deepEqual(await shapes(page), original)
  await click(0, 30)
  const handle = page.locator('.curve-handle')
  assert.equal(await handle.count(), 1)
  await handle.hover()
  await page.mouse.down()
  await move(0, -40)
  await key('Escape')
  await page.mouse.up()
  assert.deepEqual(await shapes(page), original)
  await handle.hover()
  await page.mouse.down()
  await move(0, 40)
  await page.mouse.up()
  await page.waitForFunction(() => [...road.segments.values()][0].controlPoint.y === 40)
  const edited = await shapes(page)
  await checkRenderedPaths(page)
  assert.equal(edited[0].id, original[0].id)
  assert.deepEqual(edited[0].centerLine[16], {x:0, y:20})
  await key('Control+z')
  assert.deepEqual(await shapes(page), original)
  await key('Control+y')
  assert.deepEqual(await shapes(page), edited)
  await reopenRoads(page, 1)
  assert.deepEqual(await shapes(page), edited)
  await key('d')
  await click(0, 20)
  await click(0, 65)
  await segments(3)
  await key('v')
  const split = await shapes(page)
  const left = split.find(s => s.startNodeId === original[0].startNodeId)
  const right = split.find(s => s.endNodeId === original[0].endNodeId)
  assert.deepEqual([...left.centerLine, ...right.centerLine.slice(1)], edited[0].centerLine)
  const [hub] = await junctions(page)
  assert.ok(hub.aligned && hub.arms.length === 3)
  await key('Control+z')
  await segments(1)
  assert.deepEqual(await shapes(page), edited)
  await key('Control+y')
  await segments(3)
  await reopenRoads(page, 3)
  assert.deepEqual(await shapes(page), split)
  await checkRenderedPaths(page)
  assert.deepEqual(await junctions(page), [hub])
  assert.deepEqual(errors, [])
})

test('R04: curve starts on a road and ends at a node without leaving draft splits', async t => {
  const {page, click, move, key, segments, errors} = await drawingFixture(t)
  await key('q')
  await click(-80, 0)
  await click(80, 0)
  await segments(1)
  await key('c')
  await click(0, 0)
  await move(80, 0)
  await click(80, 0)
  await move(40, 60)
  await key('Escape')
  assert.deepEqual(await page.evaluate(() => [road.nodes.size, road.segments.size]), [2,1])
  await click(0, 0)
  await click(80, 0)
  await click(40, 60)
  await segments(3)
  const [hub] = await junctions(page)
  assert.ok(hub.aligned && hub.arms.length === 3)
  assert.equal(await page.evaluate(() => road.nodes.size), 3)
  assert.deepEqual((await shapes(page)).find(s => s.controlPoint)?.controlPoint, {x:40,y:60})
  assert.deepEqual(errors, [])
})

test('R04: freehand rejects a bow tie, Backspace edits the path, release and reopen preserve it', async t => {
  const {page, move, key, segments, errors} = await drawingFixture(t)
  await key('c')
  await key('c')
  await move(-60, -35)
  await page.mouse.down()
  await move(60, 35)
  await move(-60, 35)
  await move(60, -35)
  assert.match(await page.locator('.draw-hud').innerText(), /自相交/)
  await page.mouse.up()
  assert.equal(await page.evaluate(() => road.drawingContext.state), 'IDLE')
  assert.equal(await page.evaluate(() => road.nodes.size), 0)
  await move(-60, 0)
  await page.mouse.down()
  await move(-30, 40)
  await move(0, -55)
  await key('Backspace')
  await move(30, 40)
  await move(60, 0)
  const metrics = await page.locator('.hud-metrics').innerText()
  await page.mouse.up()
  await segments(1)
  await key('v')
  const [s] = await shapes(page)
  assert.equal(s.centerLine.length, 4)
  assert.ok(Math.abs(s.length - 160) < 2 && metrics.startsWith(s.length.toFixed(1) + 'm'))
  assert.equal(s.controlPoint, undefined)
  await reopenRoads(page, 1)
  assert.deepEqual(await shapes(page), [s])
  await checkRenderedPaths(page)
  assert.deepEqual(errors, [])
})

test('R04: cancel mid-stroke, continue from endpoint, start elsewhere and snap to road', async t => {
  const {page, move, key, segments, errors} = await drawingFixture(t)
  await key('c')
  await key('c')
  await move(-75, 0)
  await page.mouse.down()
  await move(75, 0)
  await key('Escape')
  await page.mouse.up()
  assert.equal(await page.evaluate(() => road.nodes.size), 0)
  const stroke = async (start, end) => {
    await move(...start)
    await page.mouse.down()
    await move(...end)
    await page.mouse.up()
  }
  await stroke([-75,0],[10,0])
  await segments(1)
  await stroke([10,0],[75,30])
  await segments(2)
  const [a,b] = await shapes(page)
  assert.equal(a.endNodeId, b.startNodeId)
  await stroke([-40,-55],[-40,1])
  await segments(4)
  const [hub] = await junctions(page)
  assert.ok(hub.aligned && hub.arms.length === 3)
  assert.equal(await page.evaluate(() => road.nodes.size), 5)
  assert.deepEqual(errors, [])
})

test('R04: curve crossing twice creates two connected intersections, undo restores the host', async t => {
  const {page, click, key, segments, errors} = await drawingFixture(t)
  await key('q')
  await click(-85, 0)
  await click(85, 0)
  await segments(1)
  const host = await shapes(page)
  await key('c')
  await click(-65, -20)
  await click(65, -20)
  await click(0, 65)
  await segments(6)
  const hubs = await junctions(page)
  assert.equal(hubs.length, 2)
  assert.ok(hubs.every(h => h.aligned && h.arms.length === 4 && h.polygon.length >= 3))
  await checkRenderedPaths(page)
  await key('Control+z')
  await segments(1)
  assert.deepEqual(await shapes(page), host)
  await key('Control+y')
  await segments(6)
  assert.deepEqual(await junctions(page), hubs)
  await reopenRoads(page, 6)
  assert.deepEqual(await junctions(page), hubs)
  await checkRenderedPaths(page)
  assert.deepEqual(errors, [])
})

async function sectionState(page) {
  return page.evaluate(() => {
    const sorted = items => [...items].sort((a,b) => a.id.localeCompare(b.id))
    return {
      segments: sorted(road.segments.values()).map(({meshData, controlPoint, ...s}) => ({...s, controlPoint})),
      nodes: sorted(road.nodes.values()), lanes: sorted(road.lanes.values()),
      arrows: [...road.laneArrows.values()], edges: sorted(road.halfEdges.values()),
      rules: rules.serialize(sim.odMatrix, sim.vehicleMix),
    }
  })
}

async function importFile(page, content) {
  await page.evaluate(() => editor.dismissNotification())
  const chooser = page.waitForEvent('filechooser')
  if (await page.locator('.dirty-dot').count()) page.once('dialog', d => d.accept())
  await page.getByTitle('导入工程').click()
  await (await chooser).setFiles({name:'test.json', mimeType:'application/json', buffer:Buffer.from(content)})
  return page.locator('.toast').innerText()
}

test('R08: download, restore, reopen and split the restored road', async t => {
  const {page, segments, saves, errors} = await openEditor(t)
  await page.evaluate(() => {
    const [lane] = road.lanes.values()
    const nodeId = road.segments.get(lane.segmentId).endNodeId
    rules.setLaneRestriction({laneId:lane.id, speedLimit:35, markingType:'DOUBLE_SOLID_YELLOW',
      allowedVehicleTypes:['CAR','BUS'], allowLeftChange:false, allowRightChange:true, isBusOnly:false})
    road.setLaneArrow({laneId:lane.id, nodeId, allowedDirections:['RIGHT'], isManualOverride:false})
    sim.setVehicleMix({ratios:[{type:'CAR',ratio:.7},{type:'BUS',ratio:.3}]})
  })
  const original = await sectionState(page)
  const download = page.waitForEvent('download')
  await page.getByTitle('导出工程').click()
  const file = await readFile(await (await download).path(), 'utf8')
  assert.equal(await page.locator('.dirty-dot').count(), 1)
  await page.keyboard.press('Control+z')
  await segments(0)
  assert.match(await importFile(page, file), /已导入/)
  assert.deepEqual(await sectionState(page), original)
  assert.equal('meshData' in JSON.parse(file).topologyData.segments[0], false)
  assert.deepEqual(await page.evaluate(() => [editor.historyLength,projectStore.isDirty]), [0,true])
  await reopenRoads(page, 1)
  assert.deepEqual(saves[0].topologyData, JSON.parse(file).topologyData)
  assert.deepEqual(saves[0].ruleData, JSON.parse(file).ruleData)
  assert.deepEqual(await sectionState(page), original)
  await checkRenderedPaths(page)
  await page.keyboard.press('d')
  await page.keyboard.press('q')
  for (const y of [-50,50]) {
    const point = await page.evaluate(y => project(0,y), y)
    await page.mouse.move(...point)
    await page.mouse.click(...point)
  }
  await segments(4)
  await page.keyboard.press('Control+z')
  await segments(1)
  assert.deepEqual(await sectionState(page), original)
  await page.keyboard.press('Control+y')
  await segments(4)
  assert.deepEqual(errors, [])
})

test('R08: legacy flat rules preserve both lights, OD and mix, and rebuild lanes and edges', async t => {
  const {page, errors} = await openEditor(t)
  const {topologyData,ruleData} = await page.evaluate(() => JSON.parse(projectStore.exportToJson()))
  const trafficLights = topologyData.nodes.map(({id}, i) => ({
    id:'light'+i, nodeId:id, strategy:'FIXED', steps:[], sensors:[], currentStepIndex:0, timeInCurrentStep:0,
  }))
  delete topologyData.lanes
  delete topologyData.halfEdges
  delete topologyData.segments[0].centerLine
  const file = JSON.stringify({topologyData,ruleData:{trafficLights,turnRestrictions:[],laneRestrictions:[],
    laneConnectors:[],crosswalks:[],odConfig:ruleData.odConfig}})
  assert.match(await importFile(page, file), /已导入/)
  const state = await sectionState(page)
  assert.equal(state.rules.ruleSets.filter(set => set.trafficLight).length, 2)
  assert.deepEqual(state.rules.odConfig, ruleData.odConfig)
  assert.equal(state.lanes.length, 2)
  assert.equal(state.edges.length, 2)
  await reopenRoads(page, 1)
  assert.deepEqual(await sectionState(page), state)
  assert.deepEqual(errors, [])
})

test('R08: corrupt files and failed saves keep edits and undo history until retry', async t => {
  const {page, segments, errors} = await openEditor(t)
  const before = await sectionState(page)
  const savedAt = await page.evaluate(() => projectStore.lastSavedAt)
  for (const input of ['{', '{"topologyData":{},"ruleData":{}}']) {
    assert.match(await importFile(page, input), /无效的工程文件/)
    assert.deepEqual(await sectionState(page), before)
  }
  await page.route('**/api/projects/sample/snapshot', route =>
    route.fulfill({json:{success:false, message:'保存被拒绝'}}), {times:1})
  await page.getByTitle('保存项目 (Ctrl+S)').click()
  await page.getByText('保存被拒绝').waitFor()
  await page.route('**/api/projects/sample/snapshot', route =>
    route.fulfill({status:503, json:{code:503, message:'服务不可用'}}), {times:1})
  await page.keyboard.press('Control+s')
  await page.getByRole('alert').filter({hasText:'503'}).waitFor()
  assert.deepEqual(await sectionState(page), before)
  assert.deepEqual(await page.evaluate(() => [projectStore.isDirty,projectStore.lastSavedAt]), [true,savedAt])
  await page.keyboard.press('Control+z')
  await segments(0)
  await page.keyboard.press('Control+y')
  await segments(1)
  await reopenRoads(page, 1)
  assert.deepEqual(await sectionState(page), before)
  assert.deepEqual(errors, [])
})

test('R08: Ctrl+S and toolbar share a pending save and newer edits stay dirty', async t => {
  const {page, segments, errors} = await openEditor(t)
  // 默认样例绕过历史栈直接注入 OD。这里要撤销唯一一条路，不能保留对已撤销节点的引用。
  await page.evaluate(() => sim.setODMatrix({pairs:[]}))
  let release
  const pending = new Promise(resolve => { release = resolve })
  t.after(release)
  await page.route('**/api/projects/sample/snapshot', async route => {
    await pending
    await route.fallback()
  })
  const request = page.waitForRequest(r => r.method() === 'PUT')
  await page.keyboard.press('Control+s')
  await request
  const disabled = await page.getByTitle('保存项目 (Ctrl+S)').isDisabled()
  await page.keyboard.press('Control+z')
  await segments(0)
  const response = page.waitForResponse(r => r.request().method() === 'PUT')
  release()
  await response
  await page.waitForFunction(() => !!editor.notification)
  assert.deepEqual([disabled,await page.locator('.dirty-dot').count()], [true,1])
  await reopenRoads(page, 0)
  assert.deepEqual(await page.evaluate(() => sim.odMatrix.pairs), [])
  assert.deepEqual(errors, [])
})

test('R08: switching project ids requires confirmation and loads a fresh session', async t => {
  const {page,errors} = await openEditor(t)
  const original = await sectionState(page)
  await page.route('**/api/projects/other', route => route.fulfill({json:{code:200, data:{
    id:'other',name:'另一工程',topologyData:{nodes:[],segments:[]},ruleData:{ruleSets:[]},
  }}}))
  const prompts = []
  page.on('dialog', d => {
    prompts.push(d.message())
    return prompts.length === 1 ? d.dismiss() : d.accept()
  })
  await page.evaluate(async () => { await navigate('/other') })
  assert.equal(prompts.length, 1)
  assert.deepEqual(await sectionState(page), original)
  await page.evaluate(async () => { await navigate('/other') })
  await page.getByText('另一工程').waitFor()
  assert.deepEqual(await page.evaluate(() => [projectStore.currentProject.id,road.segments.size,sim.odMatrix.pairs.length,
    projectStore.isDirty,editor.historyLength]), ['other',0,0,false,0])
  assert.deepEqual(errors, [])
})

test('R08: successful replacement stops playback, invalid file keeps it running', async t => {
  const {page,errors} = await openEditor(t)
  await page.getByTitle('开始仿真').click()
  await page.waitForFunction(() => sim.currentTime > 0)
  assert.match(await importFile(page, '{'), /无效的工程文件/)
  assert.equal(await page.evaluate(() => sim.state), 'RUNNING')
  assert.match(await importFile(page, JSON.stringify({topologyData:{nodes:[],segments:[]},ruleData:{ruleSets:[]}})), /已导入/)
  assert.deepEqual(await page.evaluate(() => [sim.state, sim.currentTime, editor.viewMode, road.segments.size]),
    ['IDLE',0,'EDIT',0])
  assert.deepEqual(errors, [])
})

test('R08: an empty success response cannot mark a project saved', async t => {
  const {page, errors} = await openEditor(t)
  await page.route('**/api/projects/sample/snapshot', route => route.fulfill({json:{}}))
  await page.keyboard.press('Control+s')
  await page.locator('.toast').waitFor()
  assert.deepEqual(await page.evaluate(() => [editor.notification.type,projectStore.isDirty]), ['error',true])
  assert.deepEqual(errors, [])
})

test('R08: dirty exit prompts once, cancel retains data, browser reload is guarded', async t => {
  const {page,errors} = await openEditor(t)
  const [reload] = await Promise.all([
    page.waitForEvent('dialog'),
    page.evaluate(() => { setTimeout(() => location.reload(), 0) }),
  ])
  assert.equal(reload.type(), 'beforeunload')
  await reload.dismiss()
  const dialogs = []
  page.on('dialog', d => {
    dialogs.push(d.message())
    return dialogs.length === 1 ? d.dismiss() : d.accept()
  })
  await page.getByTitle('退出编辑器').click()
  assert.equal(await page.evaluate(() => road.segments.size), 1)
  await page.getByTitle('退出编辑器').click()
  await page.getByText('工作台').waitFor()
  assert.equal(dialogs.length, 2)
  assert.deepEqual(errors, [])
})

async function roadWidth(page) {
  return page.evaluate(() => {
    const mesh = world.children.find(o => o.userData.segmentId && !o.userData.isRoadMarking)
    const pos = mesh.geometry.getAttribute('position')
    return Math.hypot(pos.getX(0)-pos.getX(1), pos.getZ(0)-pos.getZ(1))
  })
}

test('P03: cancel, invalid references and late template responses preserve the current edit', async t => {
  const templates = ['取消测试','损坏测试','迟到测试','空白测试'].map((name,i) =>
    ({id:String(i),name,category:'CUSTOM',snapshotData:{topology:{nodes:[],segments:[]},rules:{ruleSets:[]}}}))
  const {page,errors} = await openEditor(t,true,false,templates)
  const original = await page.evaluate(()=>JSON.parse(projectStore.exportToJson()))
  templates[1].snapshotData = {topology:{...original.topologyData,nodes:[]},rules:{ruleSets:[]}}
  const requests = []
  let release
  const gate = new Promise(done=>{release=done})
  await page.route('**/api/templates/*', async route => {
    const id = route.request().url().split('/').at(-1)
    requests.push(id)
    if (id==='2') await gate
    await route.fulfill({json:{code:200,data:templates[id]}})
  })
  await page.getByTitle('项目资源').click()
  const search = page.locator('.left-panel .panel-search input')
  await search.fill('取消')
  assert.equal(await page.locator('.asset-card').count(),1)
  page.once('dialog',d=>d.dismiss())
  await page.locator('.asset-load-btn').click()
  await search.fill('')
  page.on('dialog',d=>d.accept())
  await page.getByText('损坏测试').click()
  await page.locator('.toast.error').waitFor()
  assert.deepEqual(requests,['1'])
  assert.deepEqual(await page.evaluate(()=>JSON.parse(projectStore.exportToJson()).topologyData),original.topologyData)
  assert.equal(await page.evaluate(()=>editor.canUndo),true)
  const late = page.waitForRequest('**/api/templates/2')
  await page.getByText('迟到测试').click()
  await late
  await page.getByText('空白测试').click()
  await page.locator('.toast.success').filter({hasText:'空白测试'}).waitFor()
  const returned = page.waitForResponse('**/api/templates/2')
  release()
  await (await returned).finished()
  assert.deepEqual(await page.evaluate(()=>[road.segments.size,sim.odMatrix.pairs.length,editor.historyLength]),[0,0,0])
  assert.match(await page.locator('.toast').innerText(),/空白测试/)
  assert.deepEqual(errors,[])
})

test('R05b: asymmetric template survives refresh and can be brushed onto the road', async t => {
  const {page, click, errors} = await openEditor(t)
  await page.keyboard.press('v')
  await click(.4, .5)
  const initial = await sectionState(page)
  assert.equal(await roadWidth(page), 10)
  await page.locator('.toggle-editor-btn').click()
  const panel = page.locator('.cross-section-editor')
  await panel.getByText('添加车道').click()
  await panel.locator('.lane-editor select').last().selectOption('BUS')
  assert.equal(await roadWidth(page), 13.5)
  assert.deepEqual(await sectionState(page), initial)
  await panel.locator('.name-input').fill('公交支路')
  const saved = page.waitForResponse(r => r.request().method() === 'POST')
  await panel.locator('.save-btn').click()
  const {data} = await (await saved).json()
  assert.equal(data.profile.totalWidth, 13.5)
  await page.locator('.asset-name').filter({hasText:'公交支路'}).waitFor()
  await panel.locator('.icon-btn').click()
  assert.equal(await roadWidth(page), 10)
  await reopenRoads(page, 1)
  await page.waitForSelector('.asset-name')
  assert.ok((await page.locator('.asset-name').allTextContents()).includes('公交支路'))
  assert.deepEqual(await sectionState(page), initial)
  await page.getByText('公交支路', {exact:true}).click()
  await page.keyboard.press('u')
  await click(.4, .5)
  await page.waitForFunction(() => road.lanes.size === 3)
  const changed = await sectionState(page)
  assert.deepEqual(changed.segments[0].profile, data.profile)
  assert.equal(await roadWidth(page), 13.5)
  assert.deepEqual(changed.lanes.map(l => [l.type, l.direction]),
    [['CAR','FORWARD'], ['CAR','BACKWARD'], ['BUS','BACKWARD']])
  await reopenRoads(page, 1)
  assert.deepEqual(await sectionState(page), changed)
  assert.deepEqual(errors, [])
})

test('R05b: a failed template save keeps the draft and selection intact', async t => {
  const {page, errors} = await openEditor(t)
  const names = page.locator('.asset-name')
  const before = await names.allTextContents()
  assert.ok(before.some(name=>name.includes('默认双车道')))
  await page.route('**/api/templates', route => route.request().method() === 'POST'
    ? route.fulfill({status:400, json: {code:400, message:'已存在同名自定义模板', data:null}})
    : route.fallback())
  await page.locator('.toggle-editor-btn').click()
  const panel = page.locator('.cross-section-editor')
  await panel.getByText('添加车道').click()
  await panel.locator('.name-input').fill('公交支路')
  await panel.locator('.save-btn').click()
  await page.getByText('已存在同名自定义模板').waitFor()
  assert.equal(await panel.locator('.lane-strip').count(), 3)
  assert.equal(await page.evaluate(() => editor.activeProfileId), 'default-2lane')
  assert.deepEqual(await names.allTextContents(),before)
  assert.deepEqual(errors, [])
})

test('R05b: brush preserves speed on the forward car lane', async t => {
  const {page, click, errors} = await openEditor(t)
  await page.keyboard.press('v')
  await click(.4, .5)
  const speed = page.locator('.rule-row input[type=number]').first()
  await speed.fill('30')
  await speed.blur()
  await page.waitForFunction(() => rules.laneRestrictions.size === 1)
  await page.getByText('城市主干路（含公交车道）').click()
  await page.keyboard.press('u')
  await click(.4, .5)
  await page.waitForFunction(() => road.lanes.size === 4)
  assert.deepEqual(await page.evaluate(() => [...road.lanes.values()].map(l =>
    rules.laneRestrictions.get(l.id)?.speedLimit ?? null)), [null, 30, null, null])
  const upgraded = await sectionState(page)
  assert.equal(await roadWidth(page), 19.5)
  await page.getByText('默认双车道').click()
  await page.getByText('应用当前断面').click()
  await page.waitForFunction(() => road.lanes.size === 2)
  assert.equal(await roadWidth(page), 10)
  assert.equal(await page.evaluate(() => rules.laneRestrictions.get([...road.lanes.keys()][0])?.speedLimit), 30)
  await page.keyboard.press('Control+z')
  await page.waitForFunction(() => road.lanes.size === 4)
  assert.deepEqual(await sectionState(page), upgraded)
  await reopenRoads(page, 1)
  assert.deepEqual(await sectionState(page), upgraded)
  assert.deepEqual(errors, [])
})

test('R05b: apply asymmetric edits, validate directions, redo and reopen', async t => {
  const {page, click, errors} = await openEditor(t)
  await page.keyboard.press('v')
  await click(.4, .5)
  const initial = await sectionState(page)
  await page.locator('.toggle-editor-btn').click()
  const panel = page.locator('.cross-section-editor')
  await panel.locator('.lane-editor select').first().selectOption('BACKWARD')
  assert.ok(await panel.locator('.apply-btn').isDisabled())
  assert.ok(await panel.locator('.save-btn').isDisabled())
  await panel.locator('.one-way input').check()
  assert.ok(await panel.locator('.save-btn').isEnabled())
  await panel.locator('.one-way input').uncheck()
  await panel.locator('.lane-editor select').first().selectOption('FORWARD')
  await panel.getByText('添加车道').click()
  await panel.locator('.lane-editor input').fill('4')
  await panel.locator('.lane-editor input').blur()
  await panel.locator('.median-editor select').selectOption('GRASS')
  await panel.locator('.sidewalk-editor input').first().fill('2')
  await panel.locator('.sidewalk-editor input').first().blur()
  assert.match(await panel.locator('.width-label').innerText(), /15.0 m.*正向1 反向2/)
  assert.equal(await roadWidth(page), 15)
  await panel.locator('.apply-btn').click()
  await page.waitForFunction(() => road.lanes.size === 3)
  const applied = await sectionState(page)
  assert.equal(applied.lanes[2].width, 4)
  assert.equal(applied.segments[0].profile.median.width, .5)
  await page.keyboard.press('Control+z')
  await page.waitForFunction(() => road.lanes.size === 2)
  assert.deepEqual(await sectionState(page), initial)
  await page.keyboard.press('Control+y')
  await page.waitForFunction(() => road.lanes.size === 3)
  assert.deepEqual(await sectionState(page), applied)
  await reopenRoads(page, 1)
  assert.deepEqual(await sectionState(page), applied)
  assert.equal(await roadWidth(page), 15)
  assert.deepEqual(errors, [])
})

test('R05b: connect a bus lane, reject downgrade through all three controls, replay and reload', async t => {
  const {page, click, segments, key, errors} = await drawingFixture(t)
  await click(-80, 0)
  await click(0, 0)
  await segments(1)
  await click(0, 70)
  await segments(2)
  await key('v')
  const original = await sectionState(page)
  await page.getByText('城市主干路（含公交车道）').click()
  await key('u')
  await click(-50, 0)
  await page.waitForFunction(() => road.lanes.size === 6)
  const upgraded = await sectionState(page)
  assert.notDeepEqual(upgraded.nodes, original.nodes)
  await key('l')
  const anchor = async () => {
    const point = await page.evaluate(() => {
      const mesh = world.children.find(o => o.userData.laneAnchor?.laneIndex === 0)
      return project(mesh.position.x, mesh.position.z, mesh.position.y)
    })
    await page.mouse.click(...point)
  }
  await click(-60, 0)
  await anchor()
  await click(0, 20)
  await anchor()
  await page.waitForFunction(() => rules.laneConnectors.size === 1)
  const connected = await sectionState(page)
  const status = () => page.evaluate(() => [editor.historyPointer, editor.historyLength, road.topologyVersion, rules.ruleVersion])
  const before = await status()
  await page.getByText('默认双车道').click()
  await key('u')
  await click(-60, 0)
  const conflict = async () => {
    await page.locator('.toast').filter({hasText: /#1.*连接器/}).waitFor({timeout: 2500})
    await page.locator('.toast').click()
    assert.deepEqual(await sectionState(page), connected)
    assert.deepEqual(await status(), before)
  }
  await conflict()
  await key('v')
  await click(-60, 0)
  await page.getByText('应用当前断面').click()
  await conflict()
  await page.locator('.toggle-editor-btn').click()
  const panel = page.locator('.cross-section-editor')
  await panel.getByText('删除车道').click()
  await panel.locator('.apply-btn').click()
  await conflict()
  await panel.locator('.icon-btn').click()
  await key('Control+z')
  await page.waitForFunction(() => rules.laneConnectors.size === 0)
  assert.deepEqual(await sectionState(page), upgraded)
  await key('Control+z')
  await page.waitForFunction(() => road.lanes.size === 4)
  assert.deepEqual(await sectionState(page), original)
  await key('Control+y')
  await page.waitForFunction(() => road.lanes.size === 6)
  await key('Control+y')
  await page.waitForFunction(() => rules.laneConnectors.size === 1)
  assert.deepEqual(await sectionState(page), connected)
  await reopenRoads(page, 2)
  assert.deepEqual(await sectionState(page), connected)
  assert.deepEqual(errors, [])
})

test('R06: preview cascading removal before single delete and cancel safely', async t => {
  const {page, click, errors} = await openEditor(t)
  const original = await sectionState(page)
  await page.keyboard.press('b')
  await click(.4, .5)
  assert.deepEqual(await page.evaluate(() => [road.segments.size, road.nodes.size, sim.odMatrix.pairs.length]), [1,2,1])
  const prompt = page.getByRole('dialog')
  assert.match(await prompt.innerText(), /OD.*1/)
  const highlighted = () => page.evaluate(() => world.children.filter(o =>
    o.userData.segmentId && o.material.color.getHex() === 0xe64a43).length)
  assert.equal(await highlighted(), 1)
  await page.keyboard.press('Escape')
  await prompt.waitFor({state:'hidden'})
  await page.waitForFunction(() => !world.children.some(o =>
    o.userData.segmentId && o.material.color.getHex() === 0xe64a43))
  assert.deepEqual(await sectionState(page), original)
  await page.keyboard.press('v')
  await click(.4, .5)
  await page.getByText('删除该路段').click()
  assert.match(await prompt.innerText(), /1 条路段、2 条车道、2 个节点/)
  await prompt.getByText('取消').click()
  assert.deepEqual(await sectionState(page), original)
  await page.keyboard.press('Delete')
  await prompt.getByRole('button', {name:'确认删除'}).click()
  await page.waitForFunction(() => road.segments.size === 0)
  assert.deepEqual(await page.evaluate(() => [road.nodes.size, sim.odMatrix.pairs.length, road.selectedSegmentIds.size]), [0,0,0])
  await page.keyboard.press('Control+z')
  await page.waitForFunction(() => road.segments.size === 1)
  assert.deepEqual(await sectionState(page), original)
  assert.deepEqual(errors, [])
})

test('R06: switching tools during a box selection must not delete roads', async t => {
  const {page, click, move, segments, key} = await drawingFixture(t)
  await click(-60, 0)
  await click(60, 0)
  await segments(1)
  await key('b')
  await move(-30,-20)
  await page.mouse.down()
  await move(30,20)
  await key('v')
  await page.mouse.up()
  assert.equal(await page.evaluate(() => road.segments.size), 1)
  assert.equal(await page.locator('.box-select-rect,dialog[open]').count(), 0)
})

async function signalizedCross(t) {
  const {page, click, segments, key, errors} = await drawingFixture(t)
  await key('q')
  await click(-80, 0)
  await click(80, 0)
  await segments(1)
  await click(0, -60)
  await click(0, 60)
  await segments(4)
  const [cross] = await junctions(page)
  const deletedId = await page.evaluate(hub => {
    const roads = [...road.segments.values()]
    const south = roads.find(s => s.centerLine.at(-1).y === 60)
    const west = roads.find(s => s.centerLine[0].x === -80)
    const east = roads.find(s => s.centerLine.at(-1).x === 80)
    const fromLaneId = west.id + ':lane:0'
    const toLaneId = south.id + ':lane:0'
    const inbound = south.id + ':lane:1'
    rules.addLaneConnector({id:'connector', fromLaneId, toLaneId, fromAnchor:{x:-40,y:0}, toAnchor:{x:0,y:30}})
    rules.addTurnRestriction({nodeId:hub, fromSegmentId:west.id, toSegmentId:south.id, restriction:'NO_RIGHT'})
    rules.setLaneRestriction({ laneId:inbound, speedLimit:30, markingType:'DASHED_WHITE', allowedVehicleTypes:['CAR'],
      allowLeftChange:true, allowRightChange:true, isBusOnly:false })
    road.setLaneArrow({laneId:inbound, nodeId:hub, allowedDirections:['LEFT'], isManualOverride:true})
    road.updateNode(hub, {controlMode:'TRAFFIC_LIGHT'})
    rules.addTrafficLight({id:'signal', nodeId:hub, strategy:'ACTUATED', currentStepIndex:0, timeInCurrentStep:0,
      sensors:[{id:'south', laneId:inbound, detectionZoneLength:5}],
      steps:[{id:'green', greenLanes:[inbound,fromLaneId], minGreenTime:10, maxGreenTime:20,
        yellowTime:2, allRedTime:1, sensorBindings:[{sensorId:'south',extensionSeconds:2}]}]})
    rules.addCrosswalk({id:'walk', nodeId:south.endNodeId, position:'NORTH',isActive:true})
    sim.setODMatrix({pairs:[south.endNodeId, east.endNodeId].map(toNodeId => ({
      fromNodeId:west.startNodeId, toNodeId, volumePerHour:600,
    }))})
    return south.id
  }, cross.id)
  return {page, click, segments, key, errors, deletedId, cross}
}

test('R08: local round trip retains a signalized junction and rejects stale connector references', async t => {
  const {page,errors} = await signalizedCross(t)
  const original = await sectionState(page)
  const file = await page.evaluate(() => projectStore.exportToJson())
  const bad = JSON.parse(file)
  bad.ruleData.ruleSets.find(s => s.laneConnectors.length).laneConnectors[0].fromLaneId = 'missing'
  assert.match(await importFile(page, JSON.stringify(bad)), /车道连接器/)
  assert.deepEqual(await sectionState(page), original)
  assert.match(await importFile(page, file), /已导入/)
  assert.deepEqual(await sectionState(page), original)
  await reopenRoads(page, 4)
  assert.deepEqual(await sectionState(page), original)
  await checkRenderedPaths(page)
  assert.deepEqual(errors, [])
})

test('R06: single bulldozer cut leaves a T, prunes junction references and survives replay and reload', async t => {
  const {page, click, segments, key, errors, deletedId, cross} = await signalizedCross(t)
  const before = await sectionState(page)
  const pointer = await page.evaluate(() => editor.historyPointer)
  await key('b')
  await click(0, 35)
  const prompt = page.getByRole('dialog')
  const message = await prompt.innerText()
  for (const name of ['车道连接器','车道限制','转向限制','车道箭头','人行横道','OD 对']) {
    assert.ok(message.includes(name + ' × 1'), message)
  }
  assert.match(message, /调整 1 组信控/)
  await page.waitForFunction(id => world.children.some(o =>
    o.userData.segmentId === id && o.material.color.getHex() === 0xe64a43), deletedId)
  if (process.env.R06_SCREENSHOT) await page.screenshot({path:process.env.R06_SCREENSHOT})
  assert.deepEqual(await sectionState(page), before)
  await prompt.getByRole('button', {name:'确认删除'}).click()
  await segments(3)
  const [tee] = await junctions(page)
  assert.equal(tee.id, cross.id)
  assert.ok(tee.aligned && tee.arms.length === 3 && tee.polygon.length >= 3)
  assert.notDeepEqual(tee.polygon, cross.polygon)
  assert.equal(await page.evaluate(() => editor.historyPointer), pointer + 1)
  const after = await sectionState(page)
  assert.equal(after.nodes.length, 4)
  assert.equal(after.lanes.length, 6)
  assert.equal(after.edges.length, 6)
  assert.equal(after.rules.odConfig.pairs.length, 1)
  assert.equal(after.rules.ruleSets.length, 1)
  const [set] = after.rules.ruleSets
  assert.equal(set.nodeId, tee.id)
  assert.equal(set.trafficLight.steps[0].greenLanes.length, 1)
  assert.deepEqual(set.trafficLight.steps[0].sensorBindings, [])
  assert.deepEqual(set.trafficLight.sensors, [])
  assert.ok(!JSON.stringify(after).includes(deletedId))
  assert.equal(await page.evaluate(id => world.children.some(o => o.userData.segmentId === id), deletedId), false)
  await key('Control+z')
  await segments(4)
  assert.deepEqual(await sectionState(page), before)
  await key('Control+y')
  await segments(3)
  assert.deepEqual(await sectionState(page), after)
  await reopenRoads(page, 3)
  assert.deepEqual(await sectionState(page), after)
  await checkRenderedPaths(page)
  assert.deepEqual(errors, [])
})

test('R06: reverse box selects two roads, cancel and replay as a single edit', async t => {
  const {page, click, move, segments, key, errors} = await drawingFixture(t)
  await key('q')
  for (const [i,y] of [-35,0,35].entries()) {
    await click(-75, y)
    await click(75, y)
    await segments(i+1)
  }
  const before = await sectionState(page)
  const pointer = await page.evaluate(() => editor.historyPointer)
  await key('b')
  const drag = async () => {
    await move(30,12)
    await page.mouse.down()
    await move(-30,-50)
    assert.match(await page.locator('.box-select-info').innerText(), /2 条路段/)
  }
  for (const cancel of ['Escape','blur','right','leave']) {
    await drag()
    if (cancel === 'Escape') await key(cancel)
    if (cancel === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    if (cancel === 'right') {
      await page.mouse.down({button:'right'})
      await page.mouse.up({button:'right'})
    }
    if (cancel === 'leave') await page.mouse.move(10,100)
    await page.mouse.up()
    assert.equal(await page.locator('.box-select-rect,dialog[open]').count(), 0)
    assert.equal(await page.evaluate(() => editor.historyPointer), pointer)
  }
  await drag()
  await page.mouse.up()
  const prompt = page.getByRole('dialog')
  assert.match(await prompt.innerText(), /2 条路段、4 条车道、4 个节点/)
  await prompt.getByText('取消').click()
  assert.deepEqual(await sectionState(page), before)
  await drag()
  await page.mouse.up()
  await prompt.getByRole('button', {name:'确认删除'}).click()
  await segments(1)
  const after = await sectionState(page)
  assert.equal(after.segments[0].centerLine[0].y, 35)
  assert.equal(await page.evaluate(() => editor.historyPointer), pointer+1)
  await key('Control+z')
  await segments(3)
  assert.deepEqual(await sectionState(page), before)
  await key('Control+z')
  await segments(2)
  await key('Control+y')
  await segments(3)
  await key('Control+y')
  await segments(1)
  assert.deepEqual(await sectionState(page), after)
  await reopenRoads(page, 1)
  assert.deepEqual(await sectionState(page), after)
  assert.deepEqual(errors, [])
})

test('R06: boxing only a shared node warns about attached roads and removes both', async t => {
  const {page, click, move, segments, key, errors} = await drawingFixture(t)
  await click(-70, 0)
  await click(0, 0)
  await segments(1)
  await click(0, 60)
  await segments(2)
  const before = await sectionState(page)
  await key('b')
  await move(-8,-8)
  await page.mouse.down()
  await move(8,8)
  assert.match(await page.locator('.box-select-info').innerText(), /2 条路段.*1 个节点/)
  await page.mouse.up()
  const prompt = page.getByRole('dialog')
  assert.match(await prompt.innerText(), /2 条路段因连接所选节点/)
  await prompt.getByRole('button', {name:'确认删除'}).click()
  await segments(0)
  assert.equal(await page.evaluate(() => road.nodes.size + road.lanes.size + road.halfEdges.size), 0)
  await key('Control+z')
  await segments(2)
  assert.deepEqual(await sectionState(page), before)
  assert.deepEqual(errors, [])
})

test('R06: box uses the curved path midpoint and ignores its empty chord', async t => {
  const {page, click, move, segments, key, errors} = await drawingFixture(t)
  await key('c')
  await click(-70, 0)
  await click(70, 0)
  await click(0, 60)
  await segments(1)
  const before = await sectionState(page)
  await key('b')
  for (const y of [0,30]) {
    await move(-10,y-8)
    await page.mouse.down()
    await move(10,y+8)
    await page.mouse.up()
    if (!y) assert.equal(await page.locator('dialog[open]').count(), 0)
  }
  await page.getByRole('button',{name:'确认删除'}).click()
  await segments(0)
  await key('Control+z')
  await segments(1)
  assert.deepEqual(await sectionState(page), before)
  assert.deepEqual(errors, [])
})

test('F01–03: edit speed in the panel, cross, replay a deletion, save and reload', async t => {
  const { page, click, segments, saves, errors } = await openEditor(t)
  const key = k => page.keyboard.press(k)
  const save = async () => {
    const response = page.waitForResponse(r => r.request().method() === 'PUT')
    await key('Control+s')
    await response
    return saves.at(-1)
  }
  const limits = p => p.ruleData.ruleSets.flatMap(set => set.laneRestrictions)
  await key('v')
  await click(.4, .5)
  const speed = page.locator('.rule-row input[type=number]').first()
  await speed.fill('30')
  await speed.blur()
  await page.waitForFunction(() => rules.laneRestrictions.size === 1)
  const original = await save()
  assert.equal(limits(original)[0].restriction.speedLimit, 30)
  await key('d')
  await click(.5, .25)
  await click(.5, .75)
  await segments(4)
  await key('Escape')
  await key('v')
  const ids = () => page.evaluate(() => [...road.segments.keys()].sort())
  const cross = await ids()
  const boundary = () => page.evaluate(() => [...road.nodes.values()].find(n => n.connectedSegmentIds.length >= 3)?.polygonVertices)
  const polygon = await boundary()
  assert.ok(polygon.length >= 3)
  await click(.5, .64)
  await key('Delete')
  await page.getByRole('button', {name:'确认删除'}).click()
  await segments(3)
  const deleted = await ids()
  assert.notDeepEqual(await boundary(), polygon)
  await key('Control+z')
  await segments(4)
  await page.locator('button[title*="Ctrl+Z"]').click()
  await segments(1)
  await key('Control+y')
  await segments(4)
  assert.deepEqual(await ids(), cross)
  assert.deepEqual(await boundary(), polygon)
  await page.locator('button[title*="Ctrl+Y"]').click()
  await segments(3)
  assert.deepEqual(await ids(), deleted)
  await key('Control+z')
  await segments(4)
  const saved = await save()
  assert.deepEqual(limits(saved).map(l => l.restriction.speedLimit), [30, 30])
  assert.deepEqual(saved.ruleData.odConfig, original.ruleData.odConfig)
  await page.reload()
  await page.waitForFunction(() => window.road?.segments.size === 4 && document.querySelector('canvas'))
  assert.deepEqual(await ids(), cross)
  assert.deepEqual(await boundary(), polygon)
  assert.deepEqual(await page.evaluate(() => ({
    degrees: [...road.nodes.values()].map(n => n.connectedSegmentIds.length).sort(),
    lanes: [...rules.laneRestrictions.values()].map(r => [road.lanes.get(r.laneId)?.direction, r.speedLimit]),
    od: sim.odMatrix.pairs.length,
  })), { degrees: [1, 1, 1, 1, 4], lanes: [['FORWARD', 30], ['FORWARD', 30]], od: 1 })
  assert.deepEqual(errors, [])
})

test('F05: startup error is visible and a retry can start the real Worker', async t => {
  const { page, errors } = await openEditor(t)
  await page.evaluate(() => {
    const RealWorker = window.Worker
    window.Worker = class extends RealWorker {
      constructor(...args) {
        if (String(args[0]).includes('simulation.worker')) {
          window.Worker = RealWorker
          throw new Error('startup test')
        }
        super(...args)
      }
    }
  })
  const play = page.locator('.controls .ctrl-btn').first()
  await play.click()
  await page.locator('[role=alert]').filter({ hasText: 'startup test' }).waitFor()
  assert.equal(await page.evaluate(() => sim.state), 'IDLE')
  await play.click()
  await page.waitForFunction(() => sim.currentTime > 0)
  assert.deepEqual(errors, [])
})

for (const isolated of [true, false]) {
  test('F05: Worker playback, shared memory = ' + isolated, async t => {
    const { page, errors } = await openEditor(t, isolated)
    // Guarantee a first spawn regardless of the random sample. No Worker mock.
    await page.evaluate(() => sim.updateODPair(0, { volumePerHour: 1e10 }))
    const control = i => page.locator('.controls .ctrl-btn').nth(i).click()
    await control(0)
    await page.waitForFunction(() => sim.state === 'RUNNING' || document.querySelector('[role=alert]'), null, {timeout: 5000})
      .catch(err => { throw new Error(errors.join(', ') || err.message) })
    assert.equal(await page.evaluate(() => sim.state), 'RUNNING')
    assert.equal(await page.evaluate(() => window.crossOriginIsolated), isolated)
    await page.waitForFunction(() => sim.vehicleCount > 0 && sim.getVehicleView()?.[0] > .001)
    await page.waitForFunction(() => window.carMesh?.count > 0 && Number.isFinite(window.carX))
    await page.waitForFunction(x => window.carX !== x, await page.evaluate(() => window.carX))
    await control(1)
    await page.waitForFunction(() => sim.state === 'PAUSED')
    const paused = await page.evaluate(() => [sim.currentTime, sim.getVehicleView()[0]])
    await page.waitForTimeout(150)
    assert.deepEqual(await page.evaluate(() => [sim.currentTime, sim.getVehicleView()[0]]), paused)
    await control(0)
    await page.waitForFunction(() => sim.state === 'RUNNING')
    assert.ok(await page.evaluate(time => sim.currentTime >= time, paused[0]))
    await page.waitForFunction(([time, pos]) => sim.currentTime > time && sim.getVehicleView()[0] > pos, paused)
    await control(2)
    await page.waitForFunction(() => sim.state === 'IDLE')
    assert.equal(await page.evaluate(() => window.carMesh.count), 0)
    assert.deepEqual(await page.evaluate(() => [sim.currentTime, sim.vehicleCount, sim.getVehicleView()[0]]), [0, 0, 0])
    assert.deepEqual(errors, [])
  })
}

async function g03Junction(t) {
  const fixture = await drawingFixture(t)
  const {page, key, click, segments} = fixture
  await click(-80, 0)
  await click(0, 0)
  await segments(1)
  await key('F2')
  await click(100, 0)
  await segments(2)
  await key('Escape')
  await key('F1')
  await key('c')
  await click(0, 0)
  await click(0, 65)
  await click(-12, 35)
  await segments(3)
  await key('v')
  const id = await page.evaluate(() => {
    const s = [...road.segments.values()][0]
    rules.setLaneRestriction({ laneId: s.id+':lane:0', speedLimit: 40, markingType: 'DASHED_WHITE',
      allowedVehicleTypes: ['CAR'], allowLeftChange: true, allowRightChange: true, isBusOnly: false })
    return [...road.nodes.values()].find(n => n.connectedSegmentIds.length === 3).id
  })
  const hub = () => page.evaluate(id => road.getNode(id),id)
  assert.ok(await hub())
  return {...fixture, hub}
}

test('G03: moving a shared node updates the straight, curved and graded roads together', async t => {
  const {page, key, at, move, hub, errors} = await g03Junction(t)
  const before = await sectionState(page)
  await key('e')
  await page.mouse.move(...await at(0, 0))
  await page.mouse.down()
  await move(6, 4)
  await page.mouse.up()
  const node = await hub()
  await checkRenderedPaths(page, true)
  assert.ok(Math.abs(node.position.x - 6) < .5)
  const after = await sectionState(page)
  for (const seg of after.segments) {
    const p = seg.centerLine.at(seg.startNodeId === node.id ? 0 : -1)
    assert.deepEqual(p, {x: node.position.x, y: node.position.y})
    const length = seg.centerLine.slice(1).reduce((sum,b,i) => {
      const a = seg.centerLine[i]
      return sum + Math.hypot(a.x-b.x, a.y-b.y)
    }, 0)
    assert.ok(Math.abs(seg.length - length) < 1e-6)
  }
  assert.notDeepEqual(node.polygonVertices, before.nodes.find(n => n.id === node.id).polygonVertices)
  await key('Control+z')
  assert.deepEqual(await sectionState(page), before)
  await key('Control+y')
  assert.deepEqual(await sectionState(page), after)
  await reopenRoads(page, 3)
  assert.deepEqual(await sectionState(page), after)
  assert.deepEqual(errors, [])
})

async function adjustPoint(page, field, index, dx, dy, shift = false) {
  const p = await page.evaluate(([field,index]) => {
    const {x,y,z} = world.children.find(o => o.userData[field] === index).position
    return project(x,z,y)
  }, [field,index])
  await page.mouse.move(...p)
  if (shift) await page.keyboard.down('Shift')
  await page.mouse.down()
  await page.mouse.move(p[0]+dx, p[1]+dy, {steps:4})
  await page.mouse.up()
  if (shift) await page.keyboard.up('Shift')
}

test('G03: radius, boundary vertex and 3D handle survive history, arm split and reopen', async t => {
  const {page, key, click, hub, segments, errors} = await g03Junction(t)
  await key('n')
  await click(0,0)
  const before = await hub()
  const input = page.locator('#corner-radius')
  await input.fill('2')
  await input.press('Tab')
  const rounded = await hub()
  assert.equal(rounded.tangentHandles[5].length,2)
  const count = () => page.evaluate(() => world.children.find(o => o.userData.isIntersection).geometry.attributes.position.count)
  assert.ok(await count() > before.polygonVertices.length+1)
  await adjustPoint(page,'vertexIndex',5,2,1)
  const edited = await hub()
  assert.notDeepEqual(edited.polygonVertices[5],rounded.polygonVertices[5])
  await adjustPoint(page,'handleIndex',5,1,-1)
  const tilted = await hub()
  assert.notDeepEqual(tilted.tangentHandles[5],edited.tangentHandles[5])
  await adjustPoint(page,'handleIndex',5,0,-12,true)
  const shaped = await hub()
  assert.ok(shaped.tangentHandles[5].direction.y > 0)
  await checkRenderedPaths(page,true)
  for (const expected of [tilted,edited,rounded,before]) {
    await key('Control+z')
    assert.deepEqual(await hub(),expected)
  }
  for (const expected of [rounded,edited,tilted,shaped]) {
    await key('Control+y')
    assert.deepEqual(await hub(),expected)
  }
  await key('d')
  await page.getByText('直线',{exact:true}).click()
  await click(-40,-35)
  await click(-40,0)
  await segments(5)
  const after = await hub()
  const index = after.polygonVertices.findIndex(p => Math.hypot(p.x-edited.polygonVertices[5].x,p.y-edited.polygonVertices[5].y) < 1e-6)
  assert.ok(index >= 0)
  assert.deepEqual(after.tangentHandles[index],{ ...shaped.tangentHandles[5], index })
  assert.equal(await page.evaluate(() => [...rules.laneRestrictions.values()].filter(r => r.speedLimit === 40).length), 2)
  await checkRenderedPaths(page,true)
  await reopenRoads(page,5)
  assert.deepEqual(await hub(),after)
  await checkRenderedPaths(page,true)
  await key('n')
  await click(0,0)
  await page.getByText('重置路口形状').click()
  assert.equal((await hub()).tangentHandles,undefined)
  await key('Control+z')
  assert.deepEqual(await hub(),after)
  assert.deepEqual(errors, [])
})

test('G03: real gizmo translation, rotation and scale preserve shared seams', async t => {
  const {page, key, click, hub, errors} = await g03Junction(t)
  await key('n')
  await click(0,0)
  const states = [await hub()]
  for (const [shortcut,mode,dx,dy] of [['w','translate',6,0],['e','rotate',0,3],['r','scale',4,0]]) {
    await key(shortcut)
    // 模式先变，手柄的位置和可见性在下一次 Three 场景更新时才刷新。
    await page.waitForFunction(m => world.children.some(o =>
      o.isTransformControls && o.mode === m && o.children[0].gizmo[m].visible),mode)
    const p = await page.evaluate(mode => {
      const controls = world.children.find(o => o.isTransformControls)
      const axis = mode === 'rotate' ? 'Y' : 'X'
      const handle = controls.children[0].gizmo[mode].children.find(o => o.name === axis && o.visible)
      const center = controls.object.position
      return project(center.x + .5 * handle.scale.x, center.z, center.y)
    }, mode)
    await page.mouse.move(...p)
    await page.mouse.down()
    assert.equal(await page.evaluate(() => world.children.find(o => o.isTransformControls)?.dragging),true,mode)
    await page.mouse.move(p[0]+dx,p[1]+dy,{steps:3})
    assert.deepEqual(await hub(),states.at(-1))
    await page.mouse.up()
    const node = await hub()
    assert.notDeepEqual(node.polygonVertices,states.at(-1).polygonVertices,mode)
    if (mode === 'translate') assert.ok(node.position.x > 0)
    else assert.deepEqual(node.position,states.at(-1).position)
    states.push(node)
    await checkRenderedPaths(page,true)
  }
  for (const state of states.slice(0,-1).reverse()) {
    await key('Control+z')
    assert.deepEqual(await hub(),state)
  }
  for (const state of states.slice(1)) {
    await key('Control+y')
    assert.deepEqual(await hub(),state)
  }
  await reopenRoads(page,3)
  assert.deepEqual(await hub(),states.at(-1))
  await checkRenderedPaths(page,true)
  assert.deepEqual(errors,[])
})

test('G03: cancelled or invalid drags never enter the project or its history', async t => {
  const {page, key, click, at, move, hub, errors} = await g03Junction(t)
  const before = await sectionState(page)
  await key('e')
  for (const event of ['Escape','blur','pointercancel','v','invalid']) {
    await page.mouse.move(...await at(0,0))
    await page.mouse.down()
    await move(5,3)
    assert.deepEqual(await sectionState(page),before)
    if (event === 'invalid') await move(-79,0)
    else if (event === 'blur') await page.evaluate(() => dispatchEvent(new Event('blur')))
    else if (event === 'pointercancel') await page.locator('canvas').first().dispatchEvent('pointercancel')
    else await key(event)
    await page.mouse.up()
    assert.deepEqual(await sectionState(page),before)
    await checkRenderedPaths(page,true)
    if (event === 'v') await key('e')
  }
  await key('n')
  await click(0,0)
  const position = await page.evaluate(() => {
    const p = world.children.find(o => o.userData.handleIndex === 5).position
    return project(p.x,p.z,p.y)
  })
  await page.mouse.move(...position)
  await page.mouse.down()
  await move(3,4)
  await key('Escape')
  await page.mouse.up()
  assert.equal((await hub()).tangentHandles, undefined)
  await key('Control+z')
  await page.waitForFunction(() => road.segments.size === 2)
  assert.deepEqual(errors,[])
})

test('G03: moving a signalized cross relocates lane anchors without changing its rules', async t => {
  const {page,key,click,errors} = await signalizedCross(t)
  const before = await sectionState(page)
  await key('n')
  await click(0,0)
  const input = page.locator('#corner-radius')
  await input.fill('1.5')
  await input.press('Tab')
  await key('v')
  await key('e')
  await page.mouse.move(...await page.evaluate(() => project(0,0)))
  await page.mouse.down()
  await page.mouse.move(...await page.evaluate(() => project(5,4)))
  await page.mouse.up()
  const after = await sectionState(page)
  const connector = await page.evaluate(() => rules.laneConnectors.get('connector'))
  assert.notDeepEqual(connector.fromAnchor,{x:-40,y:0})
  assert.notDeepEqual(connector.toAnchor,{x:0,y:30})
  const original = structuredClone(before.rules)
  const links = original.ruleSets.flatMap(s => s.laneConnectors ?? [])
  assert.equal(links.length,1)
  Object.assign(links[0],{fromAnchor:connector.fromAnchor,toAnchor:connector.toAnchor})
  assert.deepEqual(after.rules,original)
  assert.deepEqual(after.arrows,before.arrows)
  await checkRenderedPaths(page,true)
  await key('Control+z')
  await key('Control+z')
  assert.deepEqual(await sectionState(page),before)
  await key('Control+y')
  await key('Control+y')
  assert.deepEqual(await sectionState(page),after)
  await reopenRoads(page,4)
  assert.deepEqual(await sectionState(page),after)
  await checkRenderedPaths(page,true)
  assert.deepEqual(errors,[])
})

async function inspectScene(page, name, eye, target) {
  await page.evaluate(async ([eye, target]) => {
    viewCamera.position.set(...eye)
    viewCamera.lookAt(...target)
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  }, [eye,target])
  await page.locator('canvas').first().screenshot({path:fileURLToPath(new URL('./.cache/g04/'+name+'.png', import.meta.url))})
}

test('G04 D38: M1-A street section and junction share asphalt coordinates', async t => {
  const {page, errors, key, segments} = await drawingFixture(t)
  await key('v')
  const file = await readFile(new URL('../docs/第二轮开发/M1-A/v2.json', import.meta.url))
  assert.match(await importFile(page, file), /已导入/)
  await segments(6)
  await inspectScene(page,'block',[0,160,115],[0,0,20])
  await inspectScene(page,'avenue',[-78,14,17],[-64,0,0])
  await key('l')
  await page.evaluate(() => {
    const line = world.children.find(o => o.userData.connectorId)
    window.connectorReleased = false
    line.geometry.addEventListener('dispose', () => { window.connectorReleased = true })
  })
  await key('v')
  assert.equal(await page.evaluate(() => connectorReleased && !world.children.some(o=>o.userData.connectorId)),true)
  const parts = await page.evaluate(() => {
    const s = [...road.segments.values()].find(s => s.profile.totalWidth === 19.5)
    const group = world.getObjectByName('section:'+s.id)
    return group?.children.map(o => o.name).sort() ?? []
  })
  assert.deepEqual(parts,['curb','curb','median:GRASS','sidewalk','sidewalk'])
  assert.equal(await page.evaluate(() => {
    const surfaces = world.children.filter(o => o.userData.isIntersection || (o.userData.segmentId && !o.userData.isRoadMarking))
    return surfaces.every(o => {
      if (!o.material.map || o.material.map !== surfaces[0].material.map) return false
      if (o.userData.isIntersection && !o.getObjectByName('corner-curb')) return false
      const {position:p,uv} = o.geometry.attributes
      for (let i=0; i<p.count; i++) {
        if (uv.getX(i) !== p.getX(i)/4 || uv.getY(i) !== p.getZ(i)/4) return false
      }
      return true
    })
  }),true)
  await checkRenderedPaths(page,true)
  assert.deepEqual(errors,[])
})

test('G04 D38: signalized cross has inbound stops, guidance and visible arrow', async t => {
  const {page, key, errors} = await signalizedCross(t)
  await key('v')
  await inspectScene(page,'signal',[2,30,12],[0,0,0])
  const count = await page.evaluate(() => ['stop','guide','arrow:'].map(name => {
    let total = 0
    world.traverse(o => { if (o.name.startsWith(name) && o.geometry?.attributes.position.count) total++ })
    return total
  }))
  assert.deepEqual(count,[4,1,1])
  assert.equal(await page.evaluate(() => {
    const hub = world.children.find(o => o.userData.isIntersection)
    const arrow = world.children.find(o => o.name.startsWith('arrow:'))
    const p = arrow.geometry.attributes.position
    return hub.children.filter(o => o.name === 'stop').every(o => {
      const a = o.geometry.attributes.position
      const xs = [0,1,2,3].map(i => a.getX(i)), zs = [0,1,2,3].map(i => a.getZ(i))
      const [width,length] = [Math.max(...xs)-Math.min(...xs), Math.max(...zs)-Math.min(...zs)].sort((a,b)=>b-a)
      return Math.abs(width-3.18)<1e-4 && Math.abs(length-.4)<1e-4
    }) && p.getX(0)>0 && p.getZ(0)>9 && p.getZ(2)>9
  }),true)
  assert.deepEqual(errors,[])
})

test('G04 D39: viewport releases geometry, material and texture on exit', async t => {
  const {page,key,errors} = await g03Junction(t)
  await key('d')
  await page.mouse.click(...await page.evaluate(() => project(-40,-35)))
  await page.mouse.move(...await page.evaluate(() => project(0,-35)))
  await page.evaluate(() => {
    const g = world.getObjectByName('road-preview')
    window.cleaned = []
    for (const o of g.children) {
      const resource = o.isSprite ? o.material.map : o.geometry
      const i = cleaned.push(0)-1
      resource.addEventListener('dispose', () => cleaned[i]++)
    }
  })
  await key('v')
  assert.equal(await page.evaluate(() => !world.getObjectByName('road-preview') && cleaned.length>3 && cleaned.every(n=>n===1)),true)
  await key('Control+s')
  await page.waitForFunction(() => !document.querySelector('.dirty-dot'))
  await page.evaluate(() => {
    const ground = world.getObjectByName('ground')
    const sky = world.getObjectByName('sky')
    const objects = new Set([ground.geometry,ground.material,ground.material.uniforms.grain.value,sky.geometry,sky.material])
    world.traverse(o => {
      if (o.isMesh && (o.userData.segmentId || o.userData.isIntersection || o.parent?.userData.isIntersection || o.parent?.name.startsWith('section:') || o.parent?.parent?.name === 'pier')) {
        objects.add(o.geometry)
        objects.add(o.material)
        if (o.material.map) objects.add(o.material.map)
      }
    })
    window.disposals = [...objects].map(o => {
      const entry = {type:o.type,count:0}
      o.addEventListener('dispose', () => entry.count++)
      return entry
    })
    return navigate('/dashboard')
  })
  await page.waitForSelector('canvas',{state:'detached'})
  assert.ok(await page.evaluate(() => disposals.length > 5))
  assert.deepEqual(await page.evaluate(() => disposals.filter(x => x.count !== 1).slice(0,3)),[])
  assert.deepEqual(errors,[])
})

test('G04: bridge piers avoid the lower road, tunnel lining and asset reload', async t => {
  const {page, key, click, segments, errors} = await drawingFixture(t)
  let requests = 0
  page.on('response',r => { if (r.url().endsWith('/models/pier.gltf') && r.ok()) requests++ })
  await key('q')
  await click(-80,0)
  await click(80,0)
  await segments(1)
  await bridge10(key)
  await click(0,-45)
  await click(0,45)
  await segments(2)
  await key('F3')
  await click(-35,-45)
  await click(-35,45)
  await segments(3)
  await key('v')
  const verify = async () => {
    await page.waitForFunction(() => world.getObjectByName('pier')?.children.length)
    const state = await page.evaluate(() => {
      const parts = name => world.children.filter(o => o.name.startsWith('section:')).flatMap(o => o.children.filter(c => c.name === name))
      const supports = parts('pier')
      const wall = parts('lining')[0].geometry.attributes.position
      return {
        counts:['deck','parapet','pier','lining'].map(n => parts(n).length),
        support:supports.every(o => Math.abs(o.position.z)>7 && Math.abs(o.scale.y-9.45)<.01),
        gltf:supports.every(o => o.children[0].children[0].geometry.type === 'BufferGeometry'),
        shared:supports[0].children[0].children[0].geometry === supports[1].children[0].children[0].geometry,
        below:Array.from({length:wall.count},(_,i) => wall.getY(i)).every(y=>y<0),
      }
    })
    assert.deepEqual(state,{counts:[1,2,2,2],support:true,gltf:true,shared:true,below:true})
  }
  await verify()
  await inspectScene(page,'layers',[46,32,52],[-15,2,0])
  await inspectScene(page,'pier',[22,6,17],[0,5,26])
  await inspectScene(page,'tunnel',[-24,9,39],[-35,-2,25])
  assert.equal(requests,1)
  await reopenRoads(page,3)
  await verify()
  assert.deepEqual(errors,[])
})

test('G04: curb and barrier preview, apply, undo, redo and reopen', async t => {
  const {page,click,errors} = await openEditor(t)
  await page.keyboard.press('v')
  await click(.4,.5)
  await page.locator('.toggle-editor-btn').click()
  const panel = page.locator('.cross-section-editor')
  await panel.locator('.median-editor select').selectOption('BARRIER')
  await panel.getByLabel('路缘石').uncheck()
  const parts = () => page.evaluate(() => world.getObjectByName('section:'+road.segments.keys().next().value).children.map(o=>o.name).sort())
  const expected = ['median:BARRIER','sidewalk','sidewalk']
  assert.deepEqual(await parts(),expected)
  await panel.locator('.apply-btn').click()
  await page.waitForFunction(() => !road.segments.values().next().value.profile.sidewalk.hasCurb)
  await page.keyboard.press('Control+z')
  assert.deepEqual(await parts(),['curb','curb','sidewalk','sidewalk'])
  await page.keyboard.press('Control+y')
  assert.deepEqual(await parts(),expected)
  await reopenRoads(page,1)
  assert.deepEqual(await parts(),expected)
  assert.deepEqual(errors,[])
})

test('G04 D40: draft sidewalk width and cancel preserve G03 seams without changing the project', async t => {
  const {page,key,click,errors} = await g03Junction(t)
  await click(-40,0)
  const status = () => page.evaluate(() => [editor.historyPointer,editor.historyLength,road.topologyVersion,rules.ruleVersion])
  const version = await status()
  const before = await sectionState(page)
  await page.locator('.toggle-editor-btn').click()
  const left = page.locator('.sidewalk-editor input[type=number]').first()
  await left.fill('3')
  await left.blur()
  const width = () => page.evaluate(() => {
    const id = [...road.segments.values()].find(s=>s.centerLine[0].x===-80).id
    const p = world.children.find(o=>o.userData.segmentId===id && !o.userData.isRoadMarking).geometry.attributes.position
    return Math.abs(p.getZ(0)-p.getZ(1))
  })
  assert.equal(await width(),11.5)
  await checkRenderedPaths(page,true)
  await key('n')
  assert.equal(await width(),10)
  assert.deepEqual(await status(),version)
  await checkRenderedPaths(page,true)
  assert.deepEqual(await sectionState(page),before)
  assert.deepEqual(errors,[])
})

async function lanePoint(page, id) {
  return page.evaluate(id => {
    const mesh = world.children.find(o => o.userData.laneAnchor?.laneId === id)
    if (!mesh) throw Error('找不到车道锚点 ' + id)
    return project(mesh.position.x, mesh.position.z, mesh.position.y)
  }, id)
}

test('U35: retry after an excessive slope and split the uphill host at its own height',async t=>{
  const {page,click,key,segments,errors,snap}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-6lane'))
  await key('F2')
  await click(-80,-30)
  await key('PageUp')
  await key('PageUp')
  await click(80,-30)
  await segments(1)
  await page.evaluate(()=>rules.setLaneRestriction({
    laneId:[...road.lanes.keys()][0],speedLimit:35,markingType:'DASHED_WHITE',
    allowedVehicleTypes:['CAR'],allowLeftChange:true,allowRightChange:true,isBusOnly:false,
  }))
  const before=await sectionState(page)
  await key('F1')
  await page.evaluate(()=>editor.setActiveProfile('ramp-2lane'))
  await click(75,32)
  const hit=async (x,z)=>{
    const point=await page.evaluate(([x,z])=>project(x,-30,z),[x,z])
    await page.mouse.move(...point)
    assert.match(await snap(),/接入/)
    await page.mouse.click(...point)
  }
  await hit(55,6.1875)
  assert.match(await page.locator('.hud-reason').innerText(),/坡度超限/)
  assert.deepEqual(await sectionState(page),before)
  await hit(-25,5.1875)
  await segments(3)
  const [hub]=await junctions(page)
  assert.ok(hub.aligned)
  const joined=await sectionState(page)
  const ramp=joined.segments.find(s=>s.profile.id==='ramp-2lane')
  assert.equal(ramp.endNodeId,hub.id)
  assert.ok(Math.abs(ramp.elevation.endZ-(5.5+hub.x/80))<1e-6)
  assert.deepEqual(await page.evaluate(()=>[...rules.laneRestrictions.values()].map(r=>r.speedLimit)),[35,35])
  await key('Control+z')
  await segments(1)
  assert.deepEqual(await sectionState(page),before)
  await key('Control+y')
  await segments(3)
  await reopenRoads(page,3)
  assert.deepEqual(await sectionState(page),joined)
  await inspectScene(page,'grade-host',[13,26,36],[5,4,-14])
  assert.deepEqual(errors,[])
})

test('U35: join existing ramp ends, preserve lane data, history and the rendered seam',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('ramp-1lane'))
  await key('F2')
  await key('c')
  await click(-85,-36)
  await click(0,0)
  await click(-50,-1)
  await segments(1)
  const original=await sectionState(page)
  await key('c')
  await key('c')
  await key('F1')
  await page.keyboard.down('Alt')
  await click(1,0)
  await page.keyboard.up('Alt')
  await click(80,0)
  await segments(2)
  await key('v')
  const separate=await sectionState(page)
  assert.equal(separate.nodes.length,4)
  await click(42,0)
  await page.getByRole('button',{name:/起点接至.*4.50/}).click()
  await page.waitForFunction(()=>road.nodes.size===3)
  const joined=await sectionState(page)
  const high=original.segments[0]
  const low=joined.segments.find(s=>s.id!==high.id)
  assert.equal(low.startNodeId,high.endNodeId)
  assert.equal(low.elevation.startZ,4.5)
  assert.deepEqual(joined.lanes,separate.lanes)
  assert.ok(joined.edges.every(e=>joined.nodes.some(n=>n.id===e.originNodeId)))
  const seam=()=>page.evaluate(id=>{
    const node=road.getNode(id)
    const mesh=world.children.find(o=>o.userData.isIntersection && o.userData.nodeId===id)
    const points=mesh.geometry.attributes.position
    return node.connectedSegmentIds.map(s=>{
      const surface=world.children.find(o=>o.userData.segmentId===s && !o.userData.isRoadMarking && o.isMesh)
      const p=surface.geometry.attributes.position
      let shared=0
      for(let i=0;i<p.count;i++) for(let j=0;j<points.count;j++){
        if(Math.hypot(p.getX(i)-points.getX(j),p.getY(i)-points.getY(j),p.getZ(i)-points.getZ(j))<1e-4) shared++
      }
      return shared
    })
  },high.endNodeId)
  assert.deepEqual(await seam(),[2,2])
  for(const [action,expected] of [['z',separate],['z',original],['y',separate],['y',joined]]){
    await key('Control+'+action)
    await page.waitForFunction(n=>road.nodes.size===n,expected.nodes.length)
    assert.deepEqual(await sectionState(page),expected)
  }
  await reopenRoads(page,2)
  assert.deepEqual(await sectionState(page),joined)
  assert.deepEqual(await seam(),[2,2])
  await key('v')
  await inspectScene(page,'joined',[17,16,36],[2,4,-5])
  assert.deepEqual(errors,[])
})

test('U35: snap a curved ramp from a bridge to a ground endpoint without changing planes',async t=>{
  const {page,click,key,segments,errors,snap}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('ramp-1lane'))
  await click(38,0)
  await click(85,0)
  await segments(1)
  await key('F2')
  await click(-85,-25)
  await click(-42,-25)
  await segments(2)
  const separate=await sectionState(page)
  await key('F1')
  await key('c')
  const point=async (x,y,z)=>page.evaluate(v=>project(...v),[x,y,z])
  const start=await point(-42,-25,4.5)
  await page.mouse.move(...start)
  assert.match(await snap(),/节点/)
  assert.match(await page.locator('.hud-metrics').innerText(),/起点高程 4.50m/)
  await page.mouse.click(...start)
  const end=await point(38,0,0)
  await page.mouse.move(...end)
  const metrics=()=>page.locator('.hud-metrics').innerText()
  assert.match(await metrics(),/终点 0.00m · 高差 -4.50m/)
  await page.keyboard.down('Alt')
  assert.match(await metrics(),/终点 4.50m/)
  await page.keyboard.up('Alt')
  await page.mouse.click(...end)
  await click(0,-20)
  await segments(3)
  const joined=await sectionState(page)
  const link=joined.segments.find(s=>s.elevation.endZ!==s.elevation.startZ)
  assert.deepEqual(link?.elevation,{startZ:4.5,endZ:0,mode:'BRIDGE'})
  assert.equal(joined.nodes.length,4)
  assert.ok(reachable(joined,separate.segments.find(s=>s.elevation.startZ).startNodeId,
    separate.segments.find(s=>!s.elevation.startZ).endNodeId))
  await key('Control+z')
  await segments(2)
  assert.deepEqual(await sectionState(page),separate)
  await key('Control+y')
  await segments(3)
  await reopenRoads(page,3)
  assert.deepEqual(await sectionState(page),joined)
  await inspectScene(page,'descending',[-4,17,60],[0,1,-12])
  assert.deepEqual(errors,[])
})

for (const curved of [false,true]) test('U34: '+(curved?'return bend':'11 m ramp')+' outside the curb',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(id=>editor.setActiveProfile(id),curved?'main-6lane':'default-2lane')
  await click(-85,0)
  await click(85,0)
  await segments(1)
  await page.evaluate(()=>editor.setActiveProfile('ramp-1lane'))
  if (curved) await key('c')
  await click(0,0)
  if (!curved) await page.keyboard.down('Alt')
  await click(curved?15:5,curved?25:10)
  if (!curved) await page.keyboard.up('Alt')
  if (curved) await click(25,33)
  await segments(3)
  await key('v')
  const stats=await page.evaluate(()=>{
    const s=[...road.segments.values()].find(r=>r.profile.id==='ramp-1lane')
    const host=[...road.segments.values()].find(r=>r!==s)
    const mesh=world.children.find(o=>o.userData.segmentId===s.id && !o.userData.isRoadMarking && o.isMesh)
    const p=mesh.geometry.attributes.position
    const edge=Array.from({length:p.count},(_,i)=>p.getZ(i))
    return {gap:Math.min(...edge)-host.profile.totalWidth/2,length:s.length,count:p.count}
  })
  assert.ok(stats.gap>0 && stats.count>12,JSON.stringify(stats))
  if (!curved) assert.ok(stats.length<12)
  if (curved) await inspectScene(page,'return-bend',[6,47,16],[6,0,15])
  else await inspectScene(page,'compact',[-1,24,8],[-1,0,7])
  assert.deepEqual(errors,[])
})

for (const width of [1,2]) test('U41: automatic mainline and ramp trips, ramp lanes = '+width,async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-6lane'))
  await click(-88,45); await click(92,45); await segments(1)
  await click(48,-60); await click(48,10); await segments(2)
  await page.evaluate(n=>editor.setActiveProfile('ramp-'+n+'lane'),width)
  await key('c')
  await click(48,-28); await click(15,3); await click(48,3); await segments(4)
  await click(15,3); await click(-30,45); await click(-8,3)
  assert.equal(await page.evaluate(()=>editor.errorMessage),null)
  await segments(6)
  await key('v')
  const check = ()=>page.evaluate(()=>({
    manual:rules.laneConnectors.size,active:rules.movements.allowed.size,
    persisted:rules.serialize().ruleSets.flatMap(s=>s.laneConnectors).length,
  }))
  const expected = {manual:0,active:12+3*width,persisted:0}
  assert.deepEqual(await check(),expected)
  await key('Control+z'); await segments(4)
  await key('Control+y'); await segments(6)
  assert.deepEqual(await check(),expected)
  await reopenRoads(page,6)
  assert.deepEqual(await check(),expected)
  await page.getByTitle('仿真参数').click()
  assert.equal(await page.locator('.flow nav button').count(),4)
  await key('l')
  const result=await page.evaluate(async()=>{
    const {getSimulationWorker}=await import('/src/workers/index.ts')
    const {buildRoutes}=await import('/src/services/simulationRoutes.ts')
    const {validateRules,createValidationContext}=await import('/src/services/ruleValidation.ts')
    const issues=validateRules(createValidationContext()).issues
    const {DEFAULT_IDM,DEFAULT_MOBIL,MAX_VEHICLES,VEHICLE_BUFFER_STRIDE}=await import('/src/types/simulation.ts')
    const worker=getSimulationWorker(), mix={ratios:[{type:'CAR',ratio:1}]}, od={pairs:[]}
    const {topology,rules:input}=JSON.parse(JSON.stringify(rules.simulationInput(od,mix)))
    const graph=buildRoutes(topology,input)
    const ramps=topology.segments.filter(s=>s.profile.id.startsWith('ramp-'))
    const buffer=new ArrayBuffer(MAX_VEHICLES*VEHICLE_BUFFER_STRIDE*4)
    await worker.init(topology,input,od,DEFAULT_IDM,DEFAULT_MOBIL,mix,buffer,1972)
    await worker.start()
    const traces=new Map()
    let frame
    for(let i=0;i<1200;i++){
      frame=await worker.tick(.1)
      for(const f of frame.flights){
        const path=traces.get(f.id)??[]
        for(const p of f.samples)if(path.at(-1)!==p.segmentId)path.push(p.segmentId)
        traces.set(f.id,path)
      }
    }
    const active=new Set(frame.flights.map(f=>f.id))
    let through=0,complete=0
    for(const [id,path] of traces){
      if(active.has(id))continue
      complete++
      const first=road.getSegment(path[0]),last=road.getSegment(path.at(-1))
      const terminal=s=>[s.startNodeId,s.endNodeId].some(n=>road.getNode(n).connectedSegmentIds.length===1)
      if(!terminal(first)||!terminal(last)||path.length<2)throw Error('internal trip '+path.join(','))
      if(path.some(s=>ramps.some(r=>r.id===s))){
        if(path.length!==4||path[1]!==ramps[0].id||path[2]!==ramps[1].id)throw Error('broken ramp trip')
        through++
      }
    }
    await worker.reset()
    viewCamera.position.set(6,122,36)
    viewCamera.lookAt(6,0,0)
    return {starts:graph.defaultStarts.size,through,complete,arrivals:frame.stats.completedVehicles,issues}
  })
  console.log('U41',width,result)
  assert.equal(result.starts,4)
  assert.ok(result.through>0)
  assert.equal(result.complete,result.arrivals)
  assert.deepEqual(result.issues,[])
  await page.locator('.three-viewport').screenshot({path:'e2e/.cache/u41-'+width+'.png'})
  const overrides=await page.evaluate(async()=>{
    const {buildRoutes}=await import('/src/services/simulationRoutes.ts')
    const ramp=[...road.segments.values()].find(s=>s.profile.id.startsWith('ramp-'))
    const nodeId=ramp.startNodeId
    const links=rules.movements.inferred.get(nodeId)
    const branch=links.find(c=>road.lanes.get(c.toLaneId).segmentId===ramp.id)
    const straight=links.find(c=>c.fromLaneId===branch.fromLaneId && c!==branch)
    const adjacent=links.find(c=>c.fromLaneId!==branch.fromLaneId &&
      road.lanes.get(c.toLaneId).segmentId===road.lanes.get(straight.toLaneId).segmentId)
    rules.addLaneConnector({...straight,id:'manual',toLaneId:adjacent.toLaneId,toAnchor:adjacent.toAnchor})
    const input=()=>rules.simulationInput(sim.odMatrix,sim.vehicleMix)
    const atFork=()=>input().rules.ruleSets.find(s=>s.nodeId===nodeId).laneConnectors
      .filter(c=>c.fromLaneId===branch.fromLaneId)
    const mixed=atFork()
    rules.removeLaneConnector('manual')
    const restored=atFork().some(c=>c.id===straight.id)
    rules.setLaneRestriction({laneId:branch.toLaneId,speedLimit:40,allowedVehicleTypes:['BUS'],isBusOnly:true,
      allowLeftChange:false,allowRightChange:false,markingType:'SOLID_WHITE'})
    const snapshot=input(), graph=buildRoutes(snapshot.topology,snapshot.rules)
    const entry=[...graph.lanes.values()].find(l=>l.physicalId===branch.toLaneId)
    road.setLaneArrow({nodeId,laneId:branch.fromLaneId,isManualOverride:true,allowedDirections:['U_TURN']})
    return {mixed:mixed.length===2 && mixed.some(c=>c.id==='manual') && mixed.some(c=>c.id===branch.id),
      restored,afterArrow:atFork().length,car:graph.allows(entry.id,'CAR'),bus:graph.allows(entry.id,'BUS')}
  })
  assert.deepEqual(overrides,{mixed:true,restored:true,afterArrow:0,car:false,bus:true})
  assert.deepEqual(errors,[])
})

test('U41: no automatic ramp crossing through a median',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-6lane'))
  await click(-85,0); await click(85,0); await segments(1)
  await page.evaluate(()=>editor.setActiveProfile('ramp-1lane'))
  await key('c')
  await click(0,0); await click(34,-42); await click(34,0); await segments(3)
  await key('v')
  assert.equal(await page.evaluate(()=>rules.movements.allowed.size),6)
  assert.deepEqual(errors,[])
})

test('U34: two tight junctions share a short link and reject a folded retry',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-6lane'))
  for (const [i,y] of [-19,19].entries()) {
    await click(-65,y)
    await click(65,y)
    await segments(i+1)
  }
  await page.evaluate(()=>editor.setActiveProfile('ramp-1lane'))
  const original=await shapes(page)
  await click(0,-19)
  await click(2,19)
  await page.locator('.hud-reason').filter({hasText:/匝道转弯过急/}).waitFor({timeout:2500})
  assert.deepEqual(await shapes(page),original)
  await click(6,19)
  await segments(5)
  const links=await junctions(page)
  assert.equal(links.length,2)
  assert.ok(links.every(n=>n.aligned && n.polygon.length===9))
  await key('Control+z')
  await segments(2)
  assert.deepEqual(await shapes(page),original)
  await key('Control+y')
  await segments(5)
  await key('v')
  await reopenRoads(page,5)
  assert.deepEqual(await junctions(page),links)
  await inspectScene(page,'two-mouths',[3,56,0],[3,0,-1])
  assert.deepEqual(errors,[])
})

test('U34: short sharp ramp retains shared mouths after editing the outline and reopening',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-6lane'))
  await click(-85,0)
  await click(85,0)
  await segments(1)
  await page.evaluate(()=>editor.setActiveProfile('ramp-2lane'))
  await click(0,0)
  await click(7,-25)
  await segments(3)
  const inspect=()=>page.evaluate(()=>{
    const n=[...road.nodes.values()].find(n=>n.connectedSegmentIds.length===3)
    const surface=world.children.find(o=>o.userData.isIntersection && o.userData.nodeId===n.id)
    for (const name of ['corner-edge','corner-curb','median:CONCRETE','lane-divider-yellow']) {
      if (!surface.getObjectByName(name)) throw Error(name)
    }
    const p=surface.geometry.attributes.position
    for (const s of road.segments.values()) {
      const mesh=world.children.find(o=>o.userData.segmentId===s.id && !o.userData.isRoadMarking && o.isMesh)
      const r=mesh.geometry.attributes.position
      const k=s.startNodeId===n.id?0:r.count-2
      for (const j of [k,k+1]) {
        if (!Array.from({length:p.count},(_,i)=>i).some(i=>p.getX(i)===r.getX(j) &&
          p.getZ(i)===r.getZ(j) && p.getY(i)===r.getY(j))) throw Error('断面分离')
      }
      if (s.profile.id==='ramp-2lane' && Math.max(...Array.from({length:r.count},(_,i)=>r.getZ(i)))>=-13.5)
        throw Error('匝道穿入主路')
    }
    return {points:Array.from(p.array),vertices:n.polygonVertices,handles:n.tangentHandles}
  })
  await key('n')
  await click(0,0)
  const before=await inspect()
  const radius=page.locator('#corner-radius')
  await radius.fill('2')
  await radius.press('Tab')
  const rounded=await inspect()
  assert.equal(rounded.handles[8].length,2)
  assert.notDeepEqual(rounded.points,before.points)
  await adjustPoint(page,'vertexIndex',8,1,-3)
  const edited=await inspect()
  assert.notDeepEqual(edited.vertices,rounded.vertices)
  assert.notDeepEqual(edited.points,rounded.points)
  await adjustPoint(page,'handleIndex',8,0,-15,true)
  const lifted=await inspect()
  assert.ok(lifted.handles[8].direction.y>0)
  assert.notDeepEqual(lifted.points,edited.points)
  await page.evaluate(async()=>{
    const {junctionHeight}=await import('/src/utils/junctionMarkings.ts')
    const surface=world.children.find(o=>o.userData.isIntersection)
    const height=junctionHeight(surface.geometry)
    for (const name of ['lane-divider','lane-divider-yellow']) {
      const p=surface.getObjectByName(name).geometry.attributes.position
      for (let i=0;i<p.count;i++) {
        const z=height(p.getX(i),p.getZ(i))
        if (z===undefined || Math.abs(p.getY(i)-z-.035)>.001) throw Error('标线未贴合手调坡面')
      }
    }
  })
  await key('Control+z')
  assert.deepEqual(await inspect(),edited)
  await key('Control+z')
  assert.deepEqual(await inspect(),rounded)
  await key('Control+z')
  assert.deepEqual(await inspect(),before)
  await key('Control+y')
  await key('Control+y')
  await key('Control+y')
  assert.deepEqual(await inspect(),lifted)
  await key('v')
  await reopenRoads(page,3)
  assert.deepEqual(await inspect(),lifted)
  await inspectScene(page,'tight-ramp',[-5,43,-14],[-5,0,-15])
  await inspectScene(page,'tight-angle',[22,19,-34],[-3,0,-13])
  assert.deepEqual(errors,[])
})

test('U33: taper the median to zero and reject widening over a nearby ramp endpoint',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  const profile=id=>page.evaluate(id=>editor.setActiveProfile(id),id)
  await profile('default-2lane')
  await click(-90,0)
  await click(0,0)
  await segments(1)
  await profile('main-6lane')
  await click(90,0)
  await segments(2)
  await key('Escape')
  await key('q')
  await profile('ramp-1lane')
  await click(0,0)
  await page.keyboard.down('Alt')
  await click(-72,-11)
  await page.keyboard.up('Alt')
  await segments(3)
  await click(0,0)
  await click(75,42)
  await segments(4)
  await key('v')
  const before=await sectionState(page)
  const widths=await page.evaluate(()=>{
    const hub=world.children.find(o=>o.userData.isIntersection)
    const p=hub.children.find(o=>o.name==='median:CONCRETE').geometry.attributes.position
    const width=i=>Math.abs(p.getZ(i)-p.getZ(i+2))
    return [width(0),width(4)].sort()
  })
  assert.deepEqual(widths,[0,2])
  await profile('main-6lane')
  await key('u')
  await click(-60,0)
  await page.locator('.toast').filter({hasText:/匝道间距不足|匝道转弯过急/}).waitFor({timeout:3000})
  assert.deepEqual(await sectionState(page),before)
  await key('Control+z')
  await segments(3)
  await key('Control+y')
  await segments(4)
  await reopenRoads(page,4)
  assert.deepEqual(await sectionState(page),before)
  await inspectScene(page,'opposed-median',[0,75,1],[0,0,0])
  assert.deepEqual(errors,[])
})

test('U33: widen a graded trunk, branch towards both ends, change width and reopen',async t=>{
  const {page,click,move,key,segments,errors}=await drawingFixture(t)
  const profile=id=>page.evaluate(id=>editor.setActiveProfile(id),id)
  await profile('main-4lane')
  await click(-90,0)
  await click(0,0)
  await segments(1)
  await profile('main-6lane')
  await key('PageUp')
  await move(90,0)
  assert.match(await page.locator('.hud-metrics').innerText(),/宽 27m/)
  await click(90,0)
  await segments(2)
  await key('Escape')
  await key('F1')
  await key('q')
  const check=async count=>{
    const [hub]=await junctions(page)
    assert.ok(hub?.aligned && hub.arms.length===count)
    return page.evaluate(id=>{
      const mesh=world.children.find(o=>o.userData.isIntersection && o.userData.nodeId===id)
      const p=mesh.geometry.attributes.position
      const ports=[...road.segments.values()].map(s=>{
        const a=world.children.find(o=>o.userData.segmentId===s.id && !o.userData.isRoadMarking && o.isMesh)
          .geometry.attributes.position
        const k=s.startNodeId===id ? 0 : a.count-2
        for (const j of [k,k+1]) {
          if (!Array.from({length:p.count},(_,i)=>i).some(i=>Math.abs(a.getX(j)-p.getX(i))+
            Math.abs(a.getY(j)-p.getY(i))+Math.abs(a.getZ(j)-p.getZ(i))<1e-4)) throw Error('切口未共边 '+s.id)
        }
        const remote=s.centerLine.at(s.startNodeId===id ? -1 : 0)
        const x=a.getX(k)
        if (x*remote.x<=0) throw Error('匝道接错主路方向')
        return [x,a.getY(k),a.getZ(k),a.getZ(k+1),s.profile.totalWidth]
      })
      for (const [x,z] of ports.slice(2)) {
        const host=ports[x<0?0:1]
        if (x!==host[0] || z!==host[1]) throw Error('切面错位 '+JSON.stringify(ports))
      }
      for (const name of ['corner-edge','median:CONCRETE','lane-divider','lane-divider-yellow']) {
        if (!mesh.children.some(o=>o.name===name)) throw Error(name)
      }
      return ports
    },hub.id)
  }
  await profile('ramp-1lane')
  await click(0,0)
  await click(80,-44)
  await segments(3)
  const first=await check(3)
  assert.deepEqual(first.slice(0,2).map(p=>p[4]),[20,27])
  await profile('ramp-2lane')
  await click(-80,-42)
  await click(0,0)
  await segments(4)
  await check(4)
  await profile('ramp-1lane')
  await click(0,0)
  await click(-75,46)
  await segments(5)
  await key('v')
  const widened=await check(5)
  await profile('main-6lane')
  await key('u')
  await click(-65,0)
  await page.waitForFunction(()=>[...road.segments.values()][0].profile.totalWidth===27)
  const equal=await check(5)
  assert.notDeepEqual(equal,widened)
  await key('Control+z')
  assert.deepEqual(await check(5),widened)
  await key('Control+z')
  await segments(4)
  await key('Control+y')
  await segments(5)
  await key('Control+y')
  assert.deepEqual(await check(5),equal)
  await key('Control+z')
  await reopenRoads(page,5)
  assert.deepEqual(await check(5),widened)
  await inspectScene(page,'opposed',[0,94,0],[0,0,-1])
  await inspectScene(page,'opposed-angle',[58,31,58],[0,0,0])
  assert.deepEqual(errors,[])
})

test('U31 U32: a short curved ramp keeps its mouth and follows the edited preview', async t=>{
  const {page,click,key,move,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-6lane'))
  await click(-85,0)
  await click(85,0)
  await segments(1)
  await page.getByText('单车道匝道',{exact:true}).click()
  await key('c')
  await click(0,0)
  await click(35,-26)
  await click(12,-40)
  await segments(3)
  await key('e')
  const outline=preview=>page.evaluate(preview=>{
    const ramp=[...road.segments.values()].find(s=>s.profile.id==='ramp-1lane')
    const mesh=preview ? world.getObjectByName('road-preview').children[0] :
      world.children.find(o=>o.userData.segmentId===ramp.id && !o.userData.isRoadMarking && o.isMesh)
    const p=mesh.geometry.attributes.position
    return Array.from({length:p.count},(_,i)=>[p.getX(i),p.getZ(i)])
  },preview)
  const before=await outline(false)
  const i=Math.floor(before.length/4)*2
  await click((before[i][0]+before[i+1][0])/2,(before[i][1]+before[i+1][1])/2)
  await page.locator('.curve-handle').hover()
  await page.mouse.down()
  await move(20,-47)
  const preview=await outline(true)
  await page.mouse.up()
  await page.waitForFunction(()=>[...road.segments.values()].some(s=>s.controlPoint?.y===-47))
  const after=await outline(false)
  assert.notDeepEqual(after,before)
  assert.deepEqual(after,preview)
  assert.ok(Math.max(...after.map(p=>p[1])) < -13.5)
  await key('v')
  await click(-45,50)
  await inspectScene(page,'short-bend',[10,52,-11],[10,0,-11.5])
  assert.deepEqual(errors,[])
})

test('U31: insufficient space at the ramp end leaves the trunk unchanged and permits retry', async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-6lane'))
  await click(-85,0)
  await click(85,0)
  await segments(1)
  const before=await shapes(page)
  await page.getByText('单车道匝道',{exact:true}).click()
  await click(0,0)
  await page.keyboard.down('Alt')
  await click(65,11)
  await page.locator('.hud-reason').filter({hasText:/匝道间距不足|匝道转弯过急/}).waitFor({timeout:2500})
  await page.keyboard.up('Alt')
  assert.deepEqual(await shapes(page),before)
  await click(65,35)
  await segments(3)
  await key('Control+z')
  await segments(1)
  assert.deepEqual(await shapes(page),before)
  assert.deepEqual(errors,[])
})

test('U31: curved graded trunk and two same-side ramps share all four cut faces after editing', async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-6lane'))
  await key('c')
  await click(0,0)
  await click(-85,10)
  await click(-45,0)
  await segments(1)
  await click(0,0)
  await key('PageUp')
  await click(85,10)
  await click(45,0)
  await segments(2)
  await key('F1')
  await page.getByText('单车道匝道',{exact:true}).click()
  await key('c')
  await key('c')
  await click(0,0)
  await click(75,55)
  await segments(3)
  await click(0,0)
  await click(85,34)
  await segments(4)
  await key('e')
  const check=async()=>{
    const [hub]=await junctions(page)
    assert.ok(hub?.aligned && hub.arms.length===4)
    return page.evaluate(id=>{
      const mesh=world.children.find(o=>o.userData.isIntersection && o.userData.nodeId===id)
      const p=mesh.geometry.attributes.position
      const ports=[...road.segments.values()].map(s=>{
        const a=world.children.find(o=>o.userData.segmentId===s.id && !o.userData.isRoadMarking && o.isMesh)
          .geometry.attributes.position
        const k=s.startNodeId===id?0:a.count-2
        for (const j of [k,k+1]) {
          if (!Array.from({length:p.count},(_,i)=>i).some(i=>Math.abs(a.getX(j)-p.getX(i))+
            Math.abs(a.getY(j)-p.getY(i))+Math.abs(a.getZ(j)-p.getZ(i))<1e-4)) throw Error('切面未共边 '+s.id)
        }
        return [a.getX(k),a.getY(k),a.getZ(k)]
      })
      if (!(ports[1][1]>0 && ports[1][1]===ports[2][1] && ports[1][1]===ports[3][1])) throw Error(JSON.stringify(ports))
      for (const name of ['corner-edge','median:CONCRETE','lane-divider','lane-divider-yellow']) {
        if (!mesh.children.some(o=>o.name===name)) throw Error(name)
      }
      return ports
    },hub.id)
  }
  const before=await check()
  await click(45,3)
  await page.locator('.curve-handle').hover()
  await page.mouse.down()
  await page.mouse.move(...await page.evaluate(()=>project(45,-5,[...road.segments.values()][1].elevation.endZ/2)))
  await page.mouse.up()
  await page.waitForFunction(()=>[...road.segments.values()][1].controlPoint?.y===-5)
  const after=await check()
  assert.notDeepEqual(before,after)
  await key('Control+z')
  assert.deepEqual(await check(),before)
  await key('Control+y')
  await reopenRoads(page,4)
  assert.deepEqual(await check(),after)
  await inspectScene(page,'graded-ramps',[14,85,14],[14,0,13])
  await inspectScene(page,'graded-angle',[64,23,51],[7,0,12])
  assert.deepEqual(errors,[])
})

test('U68: through road drops the outside lanes into two single ramps',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-4lane'))
  await click(-85,0)
  await click(0,0)
  await segments(1)
  // 在空处起笔，避免从四道端点续画时继承原断面。
  await page.evaluate(()=>editor.setActiveProfile('default-2lane'))
  await click(85,0)
  await click(0,0)
  await segments(2)
  assert.deepEqual(await page.evaluate(()=>[...road.segments.values()].map(s=>s.profile.lanes.length)),[4,2])
  await page.getByText('单车道匝道',{exact:true}).click()
  await click(85,-20)
  await click(0,0)
  await segments(3)
  await click(0,0)
  await click(85,20)
  await segments(4)
  await key('v')
  await page.getByText('街区背景',{exact:true}).click()
  await page.getByText('显示网格',{exact:true}).click()
  await inspectScene(page,'hand-guides',[-8,72,.01],[-8,0,0])
  const inspect=()=>page.evaluate(()=>{
    const hub=[...road.nodes.values()].find(n=>n.connectedSegmentIds.length===4)
    const mesh=world.children.find(o=>o.userData.isIntersection && o.userData.nodeId===hub.id)
    const attr=mesh.getObjectByName('lane-divider').geometry.attributes.position
    return Array.from({length:attr.count},(_,i)=>attr.getZ(i))
  })
  const offsets=await inspect()
  // 两道段每侧 3.5 m，路肩 1.5 m，分口留缝 0.3 m。白线不应伸进匝道。
  assert.ok(offsets.every(d=>Math.abs(d)>=3.34 && Math.abs(d)<=5.46))
  for(const side of [-1,1])assert.ok(offsets.some(d=>side*d>5.29))
  await reopenRoads(page,4)
  assert.deepEqual(await inspect(),offsets)
  assert.deepEqual(errors,[])
})

for (const paired of [false,true]) test('U62: shallow ramps, divided road, opposing traffic '+paired,async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-4lane'))
  await click(-85,0)
  await click(0,0)
  await segments(1)
  const laneId=await page.evaluate(()=>{
    const laneId=[...road.lanes.keys()][0]
    rules.setLaneRestriction({laneId,speedLimit:35,markingType:'DASHED_WHITE',
      allowedVehicleTypes:['CAR'],allowLeftChange:true,allowRightChange:true,isBusOnly:false})
    return laneId
  })
  await page.getByText('单车道匝道',{exact:true}).click()
  for (const [i,y] of [-18,-6,5,17].entries()) {
    if (paired && y<0) {
      await click(85,y)
      await click(0,0)
    } else {
      await click(0,0)
      await click(85,y)
    }
    await segments(i+2)
  }
  await key('v')
  const check=async()=>page.evaluate(async laneId=>{
    const hub=[...road.nodes.values()].find(n=>n.connectedSegmentIds.length===5)
    const mesh=world.children.find(o=>o.userData.isIntersection && o.userData.nodeId===hub.id)
    if (rules.laneRestrictions.get(laneId)?.speedLimit!==35) throw Error('lost speed limit')
    const links=rules.movements.inferred.get(hub.id)
    if (links?.length!==4) throw Error('expected four directed links')
    const {buildRoutes}=await import('/src/services/simulationRoutes.ts')
    const {topology,rules:input}=rules.simulationInput(sim.odMatrix,sim.vehicleMix)
    const graph=buildRoutes(topology,input)
    const main=[...road.segments.values()].find(s=>s.profile.id==='main-4lane')
    for (const ramp of road.segments.values()) {
      if (ramp.id===main.id) continue
      const [src,dst]=ramp.startNodeId===hub.id ? [main.startNodeId,ramp.endNodeId] : [ramp.startNodeId,main.startNodeId]
      if (!Array.isArray(graph.plan(src,dst,'CAR',()=>true,()=>0))) throw Error('unreachable ramp')
    }
    return ['lane-divider','lane-divider-yellow','corner-edge'].map(name=>
      Array.from(mesh.getObjectByName(name).geometry.attributes.position.array))
  },laneId)
  await page.getByText('街区背景',{exact:true}).click()
  await inspectScene(page,paired?'paired-ramps':'forward-ramps',[0,68,0.01],[0,0,0])
  const drawn=await check()
  assert.ok(drawn.every(p=>p.length>36 && p.every(Number.isFinite)))
  for (const [i,n] of [4,3,4,5].entries()) {
    await key(i<2?'Control+z':'Control+y')
    await segments(n)
  }
  assert.deepEqual(await check(),drawn)
  // 个人匝道使用独立 ID。换名后仍须保留分合流白线、黄线、路缘及原限速。
  await page.evaluate(()=>{
    const file=JSON.parse(projectStore.exportToJson())
    for (const s of file.topologyData.segments) {
      if (s.profile.ramp) s.profile.id='personal-'+s.id
    }
    projectStore.importFromJson(JSON.stringify(file))
  })
  assert.equal(await page.evaluate(()=>[...road.segments.values()].filter(s=>s.profile.id.startsWith('personal-')).length),4)
  assert.deepEqual(await check(),drawn)
  await reopenRoads(page,5)
  assert.deepEqual(await check(),drawn)
  assert.deepEqual(errors,[])
})

test('U30: hand-drawn curved ramps meet a six-lane road without crossing its curbs', async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-6lane'))
  await click(0,0)
  await click(90,0)
  await segments(1)
  await page.getByText('单车道匝道',{exact:true}).click()
  await key('c')
  await click(0,0)
  await click(22,-32)
  await click(7,-26)
  await segments(2)
  await click(30,19)
  await click(0,0)
  await click(12,6)
  await segments(3)
  await key('v')
  const check=async()=>{
    const [hub]=await junctions(page)
    assert.ok(hub?.aligned)
    const stats=await page.evaluate(id=>{
      const surface=world.children.find(o=>o.userData.isIntersection && o.userData.nodeId===id)
      const p=surface.geometry.attributes.position
      const cuts=[...road.segments.values()].map(s=>{
        const geo=world.children.find(o=>o.userData.segmentId===s.id && !o.userData.isRoadMarking && o.isMesh).geometry
        const a=geo.attributes.position
        const k=s.startNodeId===id?0:a.count-2
        return [k,k+1].map(j=>[a.getX(j),a.getY(j),a.getZ(j)])
      })
      const shared=cuts.flat().every(([x,y,z])=>Array.from({length:p.count},(_,i)=>i)
        .some(i=>Math.abs(x-p.getX(i))+Math.abs(y-p.getY(i))+Math.abs(z-p.getZ(i))<1e-4))
      return {cuts,shared,details:surface.children.map(c=>c.name),count:p.count}
    },hub.id)
    assert.ok(stats.shared && stats.count>30 && stats.details.includes('corner-edge'),JSON.stringify(stats))
    return stats
  }
  await inspectScene(page,'hand-ramp',[15,70,5],[15,0,-3])
  assert.deepEqual(await page.evaluate(()=>[...road.segments.values()].map(s=>s.profile.totalWidth)),[27,3.5,3.5])
  const drawn=await check()
  await key('Control+z')
  await segments(2)
  await key('Control+z')
  await segments(1)
  await key('Control+y')
  await segments(2)
  await key('Control+y')
  await segments(3)
  assert.deepEqual(await check(),drawn)
  await reopenRoads(page,3)
  assert.deepEqual(await check(),drawn)
  // 旧工程保存的是局部并集轮廓。重开时只派生新切口，不改写历史中的旧顶点。
  const saved=await page.evaluate(async()=>{
    const {legacyBoundary}=await import('/src/services/topologyHealingService.ts')
    const hub=[...road.nodes.values()].find(n=>n.connectedSegmentIds.length===3)
    const ring=legacyBoundary(hub,road.segments)
    road.updateNodeBoundary(hub.id,ring)
    return ring
  })
  await reopenRoads(page,3)
  assert.deepEqual((await junctions(page))[0].polygon,saved)
  assert.deepEqual(await check(),drawn)
  assert.deepEqual(errors,[])
})

async function roadToolFixture(t) {
  const f=await drawingFixture(t)
  const {page,key}=f
  const button=name=>page.getByRole('group',{name:'道路编辑'}).getByRole('button',{name,exact:true})
  const choose=async name=>{
    await key('e')
    await button(name).click()
  }
  const preview=async name=>{
    const status=page.locator('.tool-result')
    assert.ok(await button('应用').isEnabled(),await status.textContent({timeout:2000}))
    await page.locator('.tool-preview polyline').first().waitFor({state:'attached'})
    await page.locator('.three-viewport').screenshot({path:'e2e/.cache/'+name+'.png'})
  }
  const replay=async(before,count)=>{
    const after=await sectionState(page)
    assert.notDeepEqual(after,before)
    await checkRenderedPaths(page,true)
    await key('Control+z')
    assert.deepEqual(await sectionState(page),before)
    await key('Control+y')
    assert.deepEqual(await sectionState(page),after)
    await reopenRoads(page,count)
    assert.deepEqual(await sectionState(page),after)
    await checkRenderedPaths(page,true)
    assert.deepEqual(f.errors,[])
  }
  return {...f,choose,button,preview,replay}
}

for (const name of ['线性排列','坡度调整']) test('U56: '+name+' selects a chain from two ends',async t=>{
  const {page,click,key,segments,choose,button,preview,replay}=await roadToolFixture(t)
  const slope=name==='坡度调整'
  const points=[[-80,0],[-40,15],[0,-10],[40,10],[80,0]]
  for (const [i,p] of points.entries()) {
    if (slope && i===4) {
      const end=page.getByLabel('终点高程 (m)',{exact:true})
      await end.fill('2')
      await end.press('Enter')
    }
    await click(...p)
    if (i) await segments(i)
  }
  await key('Escape')
  const start=page.getByLabel('起点高程 (m)',{exact:true})
  await start.fill('0')
  await start.press('Enter')
  await click(0,-10)
  await click(0,-55)
  await segments(5)
  const before=await sectionState(page)
  assert.equal(before.nodes.length,6)
  assert.equal(before.nodes.filter(n=>n.connectedSegmentIds.length===3).length,1)
  const count=async n=>assert.match(await page.locator('.tool-actions').innerText(),new RegExp('已选 '+n))
  await choose(name)
  await click(-80,0)
  await click(-40,15)
  assert.match(await page.locator('.tool-result').innerText(),/没有中间节点/)
  assert.ok(await button('应用').isDisabled())
  await click(40,10)
  await count(4)
  await button('退一步').click()
  await count(1)
  await button('逐点选择').click()
  await count(0)
  for (const p of points.slice(0,3)) await click(...p)
  await count(3)
  assert.ok(await button('应用').isEnabled())
  await button('两点选路').click()
  await count(0)
  await page.mouse.click(...await page.evaluate(z=>project(80,0,z),slope?2:0))
  await click(-80,0)
  await count(5)
  await preview(slope?'u56-slope':'u56-line')
  assert.equal(await page.locator('.tool-preview g').count(),5)
  assert.equal(await page.locator('.tool-preview polyline.branch').count(),1)
  assert.equal(await page.locator('.tool-preview polyline:not(.branch)').count(),4)
  assert.deepEqual(await sectionState(page),before)
  await button('应用').click()
  const after=await sectionState(page)
  const branch=before.nodes.find(n=>n.position.y===-55)
  assert.deepEqual(after.nodes.find(n=>n.id===branch.id).position,branch.position)
  const chain=after.nodes.filter(n=>n.id!==branch.id).sort((a,b)=>a.position.x-b.position.x)
  if (slope) {
    for (let i=1;i<5;i++) assert.ok(chain[i].elevation>chain[i-1].elevation)
  } else {
    assert.deepEqual(chain.map(n=>n.position.y),[0,0,0,0,0])
  }
  await replay(before,5)
})

test('U49 U50: line up, remove, keep speed, undo two edits and reopen',async t=>{
  const {page,click,key,segments,choose,button,preview,errors}=await roadToolFixture(t)
  await click(-75,0)
  await click(-20,24)
  await segments(1)
  await click(75,0)
  await segments(2)
  await page.evaluate(()=>{for(const lane of road.lanes.values()) rules.setLaneRestriction({
    laneId:lane.id,speedLimit:35,markingType:'DASHED_WHITE',allowedVehicleTypes:['CAR'],
    allowLeftChange:true,allowRightChange:true,isBusOnly:false,
  })})
  const original=await sectionState(page)
  await choose('线性排列')
  assert.equal(await button('两点选路').getAttribute('aria-pressed'),'true')
  await click(-75,0)
  await click(75,0)
  assert.match(await page.locator('.tool-actions').innerText(),/已选 3/)
  await preview('u50')
  assert.deepEqual(await sectionState(page),original)
  await button('应用').click()
  const aligned=await sectionState(page)
  assert.ok(aligned.nodes.every(n=>Math.abs(n.position.y)<.1))
  await button('移除节点').click()
  await click(-75,0)
  assert.ok(await button('应用').isDisabled())
  await click(0,0)
  await preview('u49')
  await key('Enter')
  await segments(1)
  const after=await sectionState(page)
  assert.equal(after.nodes.length,2)
  assert.equal(await page.evaluate(()=>[...rules.laneRestrictions.values()].filter(r=>r.speedLimit===35).length),2)
  await checkRenderedPaths(page,true)
  await key('Control+z')
  assert.deepEqual(await sectionState(page),aligned)
  await key('Control+z')
  assert.deepEqual(await sectionState(page),original)
  await key('Control+y')
  await key('Control+y')
  assert.deepEqual(await sectionState(page),after)
  await reopenRoads(page,1)
  assert.deepEqual(await sectionState(page),after)
  assert.deepEqual(errors,[])
})

test('U60: one circular arc with two original tangents, adjustable radius and no extra junction',async t=>{
  const {page,key,click,segments,choose,button,preview,replay}=await roadToolFixture(t)
  const top=()=>page.evaluate(async()=>{
    const height=175/Math.tan(viewCamera.fov*Math.PI/360)
    viewCamera.position.set(32,height,19.01)
    viewCamera.lookAt(32,0,19)
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
  })
  await key('q')
  for (const [i,p] of [[-24,-60],[24,-60],[-76,-25],[-76,16]].entries()) {
    await click(...p)
    if (i%2) await segments((i+1)/2)
  }
  const before=await sectionState(page)
  await choose('创建回路')
  await click(24,-60)
  await click(-76,16)
  await top()
  await preview('u60-default')
  assert.equal(await page.locator('.tool-preview polyline').count(),1)
  assert.equal(await button('圆弧回路').getAttribute('aria-pressed'),'true')
  const field=page.getByLabel('半径 (m)',{exact:true})
  assert.equal(await field.getAttribute('placeholder'),'100.0')
  await field.fill('50')
  assert.ok(await button('应用').isDisabled())
  assert.match(await page.locator('.tool-result').innerText(),/100.0/)
  await field.fill('105')
  await page.locator('.radius-handle').hover()
  await page.mouse.down()
  const drag=r=>page.evaluate(r=>project(-76+r*(1+Math.SQRT1_2),-60+r*(1+Math.SQRT1_2)),r)
  await page.mouse.move(...await drag(85),{steps:4})
  assert.equal(Number(await field.inputValue()),100)
  await page.mouse.move(...await drag(110),{steps:5})
  await page.mouse.up()
  const radius=Number(await field.inputValue())
  assert.ok(Math.abs(radius-110)<.5)
  await preview('u60-drag')
  assert.deepEqual(await sectionState(page),before)
  await button('应用').click()
  await segments(3)
  const after=await sectionState(page)
  assert.equal(after.nodes.length,4)
  assert.deepEqual(after.nodes.map(n=>n.connectedSegmentIds.length).sort(),[1,1,2,2])
  const line=after.segments.find(s=>!before.segments.some(b=>b.id===s.id)).centerLine
  assert.ok(line.length>100)
  for (const p of line.slice(1,-1)) {
    assert.ok(Math.abs(Math.hypot(p.x+76-radius,p.y+60-radius)-radius)<1e-6)
  }
  await replay(before,3)
  await top()
  await page.locator('.three-viewport').screenshot({path:'e2e/.cache/u60-built.png'})
})

test('U59: closing already connected arms creates one selectable cycle, including after reopen',async t=>{
  const {page,key,click,segments,choose,button,replay}=await roadToolFixture(t)
  await click(24,-60)
  await click(-76,-60)
  await segments(1)
  await click(-76,16)
  await segments(2)
  const before=await sectionState(page)
  await choose('创建回路')
  await click(-76,16)
  await click(24,-60)
  await key('Enter')
  await segments(3)
  const after=await sectionState(page)
  assert.equal(after.nodes.length,3)
  assert.ok(after.nodes.every(n=>n.connectedSegmentIds.length===2))
  await key('Control+z')
  await segments(2)
  await key('Control+z')
  await segments(1)
  await key('Control+y')
  await segments(2)
  await key('Control+y')
  await segments(3)
  assert.deepEqual(await sectionState(page),after)
  await replay(before,3)
  await choose('环形排列')
  await click(24,-60)
  assert.equal(await button('一键选环').getAttribute('aria-pressed'),'true')
  assert.deepEqual(await page.evaluate(()=>[road.selectedNodeIds.size,road.selectedSegmentIds.size]),[3,3])
})

test('U61: choose the U-turn before picking ends and change both extensions',async t=>{
  const {page,key,click,segments,choose,button,preview,replay}=await roadToolFixture(t)
  await key('q')
  await click(-80,-35)
  await click(0,-35)
  await segments(1)
  await click(0,35)
  await click(-80,35)
  await segments(2)
  const before=await sectionState(page)
  await choose('创建回路')
  assert.equal(await button('独立环岛').count(),0)
  await button('U 型 / 折返').click()
  await click(0,-35)
  await click(0,35)
  assert.equal(await button('U 型 / 折返').getAttribute('aria-pressed'),'true')
  await button('圆弧回路').click()
  assert.ok(await button('应用').isEnabled())
  assert.equal(await page.getByLabel('延伸 (m)',{exact:true}).count(),0)
  await button('U 型 / 折返').click()
  await page.getByLabel('延伸 (m)',{exact:true}).fill('22')
  await preview('u61-u')
  await button('应用').click()
  await segments(3)
  const after=await sectionState(page)
  assert.equal(after.nodes.length,4)
  const line=after.segments.find(s=>!before.segments.some(b=>b.id===s.id)).centerLine
  for (const p of line.slice(1,-1)) assert.ok(Math.abs(Math.hypot(p.x-22,p.y)-35)<1e-6)
  await replay(before,3)
})

test('U57: pick each node or arc after reopening and ignore the crossing street',async t=>{
  const {page,key,click,segments,choose,button,replay}=await roadToolFixture(t)
  for (const [i,p] of [[-30,0],[0,-30],[30,0],[0,30],[-30,0]].entries()) {
    await click(...p)
    if (i) await segments(i)
  }
  const before=await sectionState(page)
  await choose('环形排列')
  await click(-30,0)
  await button('应用').click()
  const {nodes:ring,segments:arcs}=await sectionState(page)
  assert.equal(arcs.length,4)
  await replay(before,4)
  await choose('环形排列')
  for (const s of arcs) {
    const p=s.centerLine[Math.floor(s.centerLine.length/2)]
    await click(p.x,p.y)
    const selected=await page.evaluate(()=>[[...road.selectedNodeIds].sort(),[...road.selectedSegmentIds].sort()])
    assert.deepEqual(selected,[ring.map(n=>n.id).sort(),arcs.map(s=>s.id).sort()])
    await button('清空').click()
  }
  for (const n of ring) {
    await click(n.position.x,n.position.y)
    assert.deepEqual(await page.evaluate(()=>[road.selectedNodeIds.size,road.selectedSegmentIds.size]),[4,4])
    await button('清空').click()
  }
  await key('d')
  await click(0,-58)
  await click(0,58)
  await segments(7)
  await choose('环形排列')
  await click(0,30)
  assert.deepEqual(await page.evaluate(()=>[...road.selectedSegmentIds].sort()),arcs.map(s=>s.id).sort())
  await page.locator('.three-viewport').screenshot({path:'e2e/.cache/u57-cross.png'})
  await page.getByRole('button',{name:/切换环路/}).click()
  assert.equal(await page.evaluate(()=>road.selectedNodeIds.size),3)
})

test('U57: one click selects the entire ring but excludes the approach',async t=>{
  const {page,key,click,segments,choose,button,preview,replay}=await roadToolFixture(t)
  const path=[[-85,0],[-40,0],[0,-35],[40,0],[0,35],[-40,0]]
  for (const [i,p] of path.entries()) {
    await click(...p)
    if (i) await segments(i)
  }
  const before=await sectionState(page)
  await choose('环形排列')
  await click(-85,0)
  assert.match(await page.locator('.tool-result').innerText(),/闭合环路/)
  assert.ok(await button('应用').isDisabled())
  await click(-40,0)
  assert.match(await page.locator('.tool-actions').innerText(),/已选 4/)
  await button('退一步').click()
  assert.match(await page.locator('.tool-actions').innerText(),/已选 0/)
  await click(40,0)
  await preview('u57')
  assert.equal(await page.locator('.tool-preview polyline.branch').count(),1)
  assert.equal(await page.locator('.tool-preview polyline:not(.branch)').count(),4)
  await key('Enter')
  const after=await sectionState(page)
  assert.equal(after.nodes.filter(n=>Math.abs(Math.hypot(n.position.x,n.position.y)-37.5)<.01).length,4)
  assert.ok(after.nodes.some(n=>n.position.x===-85))
  await replay(before,5)
})

test('U51: arrange a closed road as four circular arcs, cancel and apply',async t=>{
  const {page,click,key,segments,choose,button,preview,replay}=await roadToolFixture(t)
  const points=[[-50,-30],[50,-30],[50,30],[-50,30]]
  for (const [i,p] of [...points,points[0]].entries()) {
    await click(...p)
    if (i) await segments(i)
  }
  await segments(4)
  const before=await sectionState(page)
  await choose('环形排列')
  assert.equal(await button('一键选环').getAttribute('aria-pressed'),'true')
  await button('逐点选择').click()
  for (const p of points) await click(...p)
  await key('Escape')
  assert.deepEqual(await sectionState(page),before)
  await button('环形排列').click()
  await click(...points[0])
  assert.match(await page.locator('.tool-actions').innerText(),/已选 4/)
  await page.getByLabel('半径 (m)',{exact:true}).fill('45')
  await preview('u51')
  await button('应用').click()
  for (const s of (await sectionState(page)).segments) {
    assert.ok(s.centerLine.length>20)
    assert.ok(s.centerLine.every(p=>Math.abs(Math.hypot(p.x,p.y)-45)<.1))
  }
  await replay(before,4)
})

test('U52: slope by actual distance with fixed heights at both ends',async t=>{
  const {page,click,segments,choose,button,preview,replay}=await roadToolFixture(t)
  await click(-80,0)
  await click(-20,0)
  await segments(1)
  const end=page.getByLabel('终点高程 (m)',{exact:true})
  await end.fill('4')
  await end.press('Enter')
  await click(80,0)
  await segments(2)
  const before=await sectionState(page)
  await choose('坡度调整')
  await click(-80,0)
  await page.mouse.click(...await page.evaluate(()=>project(80,0,4)))
  assert.match(await page.locator('.tool-actions').innerText(),/已选 3/)
  await preview('u52')
  await button('应用').click()
  const after=await sectionState(page)
  assert.ok(Math.abs(after.nodes.find(n=>n.connectedSegmentIds.length===2).elevation-1.5)<.01)
  await replay(before,2)
})

for(const [id,name] of [['u53','创建回路'],['u54','创建连接'],['u55','创建曲线']]) {
  test(id.toUpperCase()+': '+name+' between separate stubs and reopen',async t=>{
    const {page,key,click,segments,choose,button,preview,replay}=await roadToolFixture(t)
    await key('q')
    const loop=id==='u53'
    await click(-80,-30)
    await click(loop?0:-35,-30)
    await segments(1)
    await click(loop?0:35,30)
    await click(loop?-80:80,30)
    await segments(2)
    const before=await sectionState(page)
    await choose(name)
    await click(loop?-12:-45,-30)
    await click(loop?-12:45,30)
    if (loop) assert.equal(await button('U 型 / 折返').getAttribute('aria-pressed'),'true')
    await preview(id)
    await button('应用').click()
    await segments(3)
    const s=(await sectionState(page)).segments.find(s=>s.centerLine.length>2)
    assert.ok(s.centerLine.length>10)
    assert.ok(s.centerLine[1].x>s.centerLine[0].x)
    assert.equal(s.centerLine.at(-1).x>s.centerLine.at(-2).x,!loop)
    await replay(before,3)
  })
}

test('U48: dragging an inserted ramp node moves both sampled curves smoothly',async t=>{
  const {page,click,key,move,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.getByText('单车道匝道',{exact:true}).click()
  await key('c')
  await click(-60,-40)
  await click(60,-40)
  await click(0,40)
  await segments(1)
  const original=await sectionState(page)
  await key('e')
  await page.getByRole('button',{name:'添加节点',exact:true}).click()
  await click(0,0)
  await segments(2)
  await key('Escape')
  const split=await sectionState(page)
  const mid=split.nodes.find(n=>n.connectedSegmentIds.length===2)
  const surfaces=()=>page.evaluate(()=>[...road.segments.keys()].map(id=>{
    const mesh=world.children.find(o=>o.userData.segmentId===id && o.isMesh && !o.userData.isRoadMarking)
    return [...mesh.geometry.attributes.position.array]
  }))
  const before=await surfaces()
  await move(mid.position.x,mid.position.y)
  await page.mouse.down()
  await move(0,14)
  const preview=await surfaces()
  assert.notDeepEqual(preview,before)
  assert.deepEqual(await sectionState(page),split)
  await page.mouse.up()
  await page.waitForFunction(id=>road.nodes.get(id).position.y>13,mid.id)
  const saved=await sectionState(page)
  assert.deepEqual(await surfaces(),preview)
  await inspectScene(page,'u48',[0,68,5.01],[0,0,5])
  for (const s of saved.segments) {
    const line=s.startNodeId===mid.id?s.centerLine:s.centerLine.slice().reverse()
    assert.ok(line[1].y>12,'adjacent sample stayed at y='+line[1].y)
    assert.ok(line.every((p,i)=>!i || Math.abs(p.x)>Math.abs(line[i-1].x)))
  }
  await key('Control+z')
  assert.deepEqual(await sectionState(page),split)
  await key('Control+z')
  await segments(1)
  assert.deepEqual(await sectionState(page),original)
  await key('Control+y')
  await segments(2)
  await key('Control+y')
  assert.deepEqual(await sectionState(page),saved)
  await reopenRoads(page,2)
  assert.deepEqual(await sectionState(page),saved)
  assert.deepEqual(errors,[])
})

test('U71 D88: split the returning loop twice on the rendered pavement',async t=>{
  const {page,key,segments,errors}=await drawingFixture(t)
  await loadInterchange(page,'century')
  const original=await sectionState(page)
  const line=original.segments.find(s=>s.id==='south-loop-west').centerLine
  await key('e')
  await page.getByRole('button',{name:'添加节点',exact:true}).click()
  for(const [i,index] of [50,69].entries()){
    const {x,y}=line[index]
    await inspectScene(page,'century-loop-'+i,[x,108,y+.01],[x,10,y])
    await page.mouse.click(...await page.evaluate(([x,y])=>project(x,y,10),[x,y]))
    await segments(40+i)
    const node=await page.evaluate(()=>road.nodes.get([...road.selectedNodeIds][0]))
    assert.ok(Math.hypot(node.position.x-x,node.position.y-y)<.5)
  }
  await key('Escape')
  const saved=await sectionState(page)
  assert.equal(saved.rules.ruleSets.flatMap(r=>r.laneRestrictions).length,
    original.rules.ruleSets.flatMap(r=>r.laneRestrictions).length+4)
  await key('Control+z')
  await key('Control+z')
  assert.deepEqual(await sectionState(page),original)
  await key('Control+y')
  await key('Control+y')
  assert.deepEqual(await sectionState(page),saved)
  await reopenRoads(page,41)
  assert.deepEqual(await sectionState(page),saved)
  assert.deepEqual(errors,[])
})

test('U48: move a new node on the elevated interchange ramp after reopening',async t=>{
  const {page,key,segments,errors}=await drawingFixture(t)
  await loadInterchange(page,'century')
  const count=await page.evaluate(()=>road.segments.size+1)
  const {x,y}=await page.evaluate(()=>road.segments.get('north-over').centerLine[17])
  const focus=name=>inspectScene(page,name,[x,139,y+.01],[x,0,y])
  await key('e')
  await page.getByRole('button',{name:'添加节点',exact:true}).click()
  await focus('u48-bridge-start')
  await page.mouse.click(...await page.evaluate(([x,y])=>project(x,y,24),[x,y]))
  await segments(count)
  const mid=await page.evaluate(()=>road.nodes.get([...road.selectedNodeIds][0]))
  assert.equal(mid.elevation,24)
  await reopenRoads(page,count)
  const split=await sectionState(page)
  await key('e')
  await focus('u48-bridge-split')
  const at=x=>page.evaluate(([x,y,z])=>project(x,y,z),[x,mid.position.y,mid.elevation])
  await page.mouse.move(...await at(mid.position.x))
  await page.mouse.down()
  await page.mouse.move(...await at(x+14))
  await page.mouse.up()
  await focus('u48-bridge')
  const moved=await sectionState(page)
  const node=moved.nodes.find(n=>n.id===mid.id)
  assert.ok(Math.abs(node.position.x-x-14)<.5,JSON.stringify(node.position))
  assert.equal(node.elevation,mid.elevation)
  for (const id of mid.connectedSegmentIds) {
    const before=split.segments.find(s=>s.id===id)
    const after=moved.segments.find(s=>s.id===id)
    const i=before.startNodeId===mid.id?1:-2
    assert.ok(after.centerLine.at(i).x-before.centerLine.at(i).x>13)
  }
  await reopenRoads(page,count)
  assert.deepEqual(await sectionState(page),moved)
  assert.deepEqual(errors,[])
})

test('U45: add two nodes to a slope, keep lane rules, undo both and reopen',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await click(-75,0)
  const end=page.getByLabel('终点高程 (m)',{exact:true})
  await end.fill('6')
  await end.press('Enter')
  await click(75,0)
  await segments(1)
  await page.evaluate(()=>rules.setLaneRestriction({
    laneId:[...road.lanes.keys()][0],speedLimit:35,markingType:'DASHED_WHITE',
    allowedVehicleTypes:['CAR'],allowLeftChange:true,allowRightChange:true,isBusOnly:false,
  }))
  const original=await sectionState(page)
  await key('e')
  const button=page.getByRole('button',{name:'添加节点',exact:true})
  await button.click()
  const at=x=>page.evaluate(x=>project(x,1,(x+75)*.04),x)
  await page.mouse.click(...await at(-72))
  assert.match(await page.locator('.toast').innerText(),/5m/)
  assert.deepEqual(await sectionState(page),original)
  for (const [i,x] of [-25,25].entries()) {
    const p=await at(x)
    await page.mouse.move(...p)
    await page.getByRole('group',{name:'道路编辑'}).getByText(/m ＋/).waitFor()
    if (i) await page.locator('.three-viewport').screenshot({path:'e2e/.cache/u45.png'})
    await page.mouse.click(...p)
    await segments(i+2)
    const node=await page.evaluate(()=>road.nodes.get([...road.selectedNodeIds][0]))
    assert.ok(Math.abs(node.position.x-x)<.5 && Math.abs(node.position.y)<.01)
    assert.ok(Math.abs(node.elevation-(x+75)*.04)<.03)
    assert.equal(node.connectedSegmentIds.length,2)
  }
  await key('Escape')
  assert.equal(await button.getAttribute('aria-pressed'),'false')
  const saved=await sectionState(page)
  assert.equal(await page.evaluate(()=>[...rules.laneRestrictions.values()].filter(r=>
    road.lanes.has(r.laneId) && r.speedLimit===35).length),3)
  for (const n of [2,1]) { await key('Control+z'); await segments(n) }
  assert.deepEqual(await sectionState(page),original)
  for (const n of [2,3]) { await key('Control+y'); await segments(n) }
  assert.deepEqual(await sectionState(page),saved)
  await reopenRoads(page,3)
  assert.deepEqual(await sectionState(page),saved)
  assert.deepEqual(errors,[])
})

test('U45: split only the visible curved bridge above a ground road',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await click(0,-60)
  await click(0,55)
  await segments(1)
  const ground=(await sectionState(page)).segments[0]
  await bridge10(key)
  await key('c')
  await click(-70,0)
  await click(70,0)
  await click(0,50)
  await segments(2)
  await key('e')
  await page.getByRole('button',{name:'添加节点',exact:true}).click()
  await page.mouse.click(...await page.evaluate(()=>project(0,25,10)))
  await segments(3)
  const saved=await sectionState(page)
  assert.deepEqual(saved.segments.find(s=>s.id===ground.id),ground)
  const mid=saved.nodes.find(n=>n.connectedSegmentIds.length===2)
  assert.equal(mid.elevation,10)
  assert.ok(Math.hypot(mid.position.x,mid.position.y-25)<.5)
  assert.ok(saved.segments.filter(s=>s.id!==ground.id).every(s=>s.centerLine.length>2))
  await reopenRoads(page,3)
  assert.deepEqual(await sectionState(page),saved)
  assert.deepEqual(errors,[])
})

test('U45: keep the main road median, move the new node and snap a branch to it',async t=>{
  const {page,click,move,key,segments,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-6lane'))
  await click(-80,0)
  await click(80,0)
  await segments(1)
  await key('e')
  await page.getByRole('button',{name:'添加节点',exact:true}).click()
  await click(0,0)
  await segments(2)
  await key('Escape')
  const id=await page.evaluate(()=>[...road.selectedNodeIds][0])
  const parts=await page.evaluate(id=>world.children.find(o=>o.userData.isIntersection &&
    o.userData.nodeId===id)?.children.map(o=>o.name),id)
  assert.ok(parts?.includes('median:CONCRETE'),JSON.stringify(parts))
  await move(0,0)
  await page.mouse.down()
  await move(0,10)
  await page.mouse.up()
  await page.waitForFunction(id=>road.nodes.get(id).position.y>9,id)
  await key('d')
  await click(0,10)
  await click(0,55)
  await segments(3)
  assert.equal((await junctions(page))[0].id,id)
  assert.deepEqual(errors,[])
})

test('U46: two-lane ramp bend keeps both edges and its divider after reopening',async t=>{
  const {page,click,key,segments,errors}=await drawingFixture(t)
  await page.getByText('双车道匝道',{exact:true}).click()
  await click(-75,-25)
  await click(-20,-25)
  await segments(1)
  await click(-20,35)
  await segments(2)
  await reopenRoads(page,2)
  await key('r')
  await page.getByRole('button',{name:'路口',exact:true}).click()
  await inspectScene(page,'ramp-corner',[-26,40,-18],[-26,0,-19])
  const names=await page.evaluate(()=>world.children.find(o=>o.userData.isIntersection)?.children.map(o=>o.name))
  assert.ok(names?.includes('corner-edge') && names.includes('lane-divider'),JSON.stringify(names))
  assert.deepEqual(errors,[])
})

test('U30: draw a two-lane ramp on a through road, keep the median and lane lines',async t=>{
  const {page,click,segments,key,errors}=await drawingFixture(t)
  await key('q')
  await page.evaluate(()=>editor.setActiveProfile('main-6lane'))
  await click(-85,0)
  await click(85,0)
  await segments(1)
  await page.getByText('双车道匝道',{exact:true}).click()
  await click(0,0)
  await click(75,29)
  await segments(3)
  await key('v')
  const check=async()=>{
    const [node]=await junctions(page)
    assert.ok(node?.aligned)
    const gap=await page.evaluate(()=>{
      const [ramp]=[...road.segments.values()].filter(s=>s.profile.id==='ramp-2lane')
      const p=world.children.find(o=>o.userData.segmentId===ramp.id && !o.userData.isRoadMarking && o.isMesh)
        .geometry.attributes.position
      return Math.min(...Array.from({length:p.count},(_,i)=>p.getZ(i)))-13.5
    })
    assert.ok(Math.abs(gap-.3)<.002,'U47: keep a narrow gap outside the sidewalk, gap='+gap)
    const children=await page.evaluate(id=>world.children.find(o=>o.userData.isIntersection &&
      o.userData.nodeId===id).children.map(o=>o.name),node.id)
    for (const name of ['corner-edge','median:CONCRETE','lane-divider','lane-divider-yellow']) {
      assert.ok(children.includes(name),JSON.stringify(children))
    }
  }
  await inspectScene(page,'hand-merge',[8,68,15],[8,0,6])
  await check()
  await reopenRoads(page,3)
  await check()
  assert.deepEqual(errors,[])
})

test('U15 U17: draw single and double lane ramps, keep dividers across a two-arm node',async t=>{
  const {page,click,segments,key,errors}=await drawingFixture(t)
  const search=page.locator('.panel-search input')
  await search.fill('匝道')
  const brushes=page.locator('.asset-item')
  for (const name of ['单车道匝道','双车道匝道']) {
    assert.equal(await brushes.getByText(name,{exact:true}).count(),1)
  }
  await page.getByText('双车道匝道',{exact:true}).click()
  await click(-80,0)
  await click(0,0)
  await segments(1)
  await click(80,0)
  await segments(2)
  await key('Escape')
  await page.getByText('单车道匝道',{exact:true}).click()
  await click(-70,50)
  await click(70,50)
  await segments(3)
  await key('v')
  const verify=async()=>{
    assert.deepEqual(await page.evaluate(()=>[...road.segments.values()].map(s=>
      [s.profile.totalWidth,s.profile.lanes.length,s.profile.lanes.every(l=>l.direction==='FORWARD')])
      .sort((a,b)=>a[0]-b[0])),[[3.5,1,true],[7,2,true],[7,2,true]])
    await page.waitForFunction(()=>world.getObjectByName('lane-divider'))
    assert.ok(await page.evaluate(()=>{
      const p=world.getObjectByName('lane-divider').geometry.attributes.position
      return p.count>0 && Array.from({length:p.count},(_,i)=>Math.abs(p.getZ(i))).every(d=>Math.abs(d-.075)<.01)
    }))
  }
  await verify()
  await reopenRoads(page,3)
  await verify()
  assert.deepEqual(errors,[])
})

test('T01: directed cross, drag and click, manual arrows, ban, locate and replay', async t => {
  const {page, click, segments, key, errors} = await drawingFixture(t)
  await key('q')
  await click(-80, 0)
  await click(80, 0)
  await segments(1)
  await click(0, -60)
  await click(0, 60)
  await segments(4)
  const [{id:hub}] = await junctions(page)
  const [w,e,n,s] = await page.evaluate(() => {
    const all = [...road.segments.values()]
    return [all.find(r=>r.centerLine[0].x===-80),all.find(r=>r.centerLine.at(-1).x===80),
      all.find(r=>r.centerLine[0].y===-60),all.find(r=>r.centerLine.at(-1).y===60)].map(r=>r.id)
  })
  const other = id => id + ':lane:1'
  const first = id => id + ':lane:0'
  const west = first(w), north = other(n), east = first(e), south = first(s)
  const anchors = () => page.evaluate(() => world.children.flatMap(o => o.userData.laneAnchor?.laneId ?? []).sort())
  const tap = async id => page.mouse.click(...await lanePoint(page,id))
  const read = () => page.evaluate(hub => {
    const junction = rules.movements.junctions.get(hub)
    const input = rules.simulationInput(sim.odMatrix,sim.vehicleMix)
    return {
      rows: Object.fromEntries([...junction.incoming].map(([id,r]) => [id,[r.manual,r.directions,r.exits]])),
      links: input.rules.ruleSets.flatMap(r=>r.laneConnectors.map(c=>c.toLaneId)),
      overrides: [...road.laneArrows.values()], bans: [...rules.turnRestrictions.values()],
      arrows: input.topology.laneArrows, configured: [...rules.laneConnectors.values()],
    }
  },hub)
  await key('l')
  assert.deepEqual(await anchors(), [west,other(e),first(n),other(s)].sort())
  await page.mouse.move(...await lanePoint(page,west))
  await page.mouse.down()
  assert.deepEqual(await anchors(), [west,north,east,south,other(w)].sort())
  await page.mouse.move(...await lanePoint(page,north),{steps:5})
  await page.mouse.up()
  await page.waitForFunction(()=>rules.laneConnectors.size===1)
  for (const id of [east,south]) {
    await tap(west)
    await tap(id)
  }
  const auto = await read()
  assert.deepEqual(auto.rows[west],[false,['LEFT','STRAIGHT','RIGHT'],[north,east,south]])
  assert.deepEqual(auto.overrides,[])
  assert.deepEqual(auto.arrows,[{nodeId:hub,laneId:west,allowedDirections:['LEFT','STRAIGHT','RIGHT'],isManualOverride:false}])
  assert.deepEqual(await page.evaluate(()=>world.children.filter(o=>o.userData.connectorId)
    .map(o=>o.geometry.attributes.position.count)),[65,65,65])
  const pointer = await page.evaluate(()=>editor.historyPointer)
  await tap(west)
  await tap(east)
  assert.equal(await page.evaluate(()=>editor.historyPointer),pointer+1)
  const removed = await read()
  assert.deepEqual(removed.links,[north,south])
  assert.deepEqual(removed.rows[west],[false,['LEFT','RIGHT'],[north,south]])
  assert.equal(await page.evaluate(()=>world.children.filter(o=>o.userData.connectorId).length),2)
  await key('Control+z')
  assert.deepEqual(await read(),auto)
  await key('Control+y')
  assert.deepEqual(await read(),removed)
  await key('Control+z')
  await page.mouse.move(...await lanePoint(page,west))
  await page.mouse.down()
  await page.mouse.move(...await lanePoint(page,east),{steps:5})
  await page.mouse.up()
  await page.waitForFunction(()=>rules.laneConnectors.size===2)
  assert.deepEqual(await read(),removed)
  await key('Control+z')
  assert.deepEqual(await read(),auto)
  await key('a')
  const picker = page.locator('.arrow-picker')
  const checks = () => picker.locator('input').evaluateAll(items=>items.map(i=>i.checked))
  await tap(west)
  assert.deepEqual(await checks(),[true,true,true,false])
  await picker.getByText('右转').click()
  await picker.getByText('确定').click()
  const manual = await read()
  assert.deepEqual(manual.rows[west],[true,['LEFT','STRAIGHT'],[north,east]])
  assert.deepEqual(manual.links,[north,east])
  await tap(other(e))
  assert.deepEqual(await checks(),[false,false,false,false])
  await picker.getByText('直行').click()
  await picker.getByText('确定').click()
  assert.equal((await read()).overrides.find(a=>a.laneId===other(e)).nodeId,hub)
  await key('Control+z')
  await tap(west)
  assert.deepEqual(await checks(),[true,true,false,false])
  await picker.getByText('恢复自动').click()
  assert.deepEqual(await read(),auto)
  await key('Control+z')
  assert.deepEqual(await read(),manual)
  await key('g')
  await click(0,0)
  const selects = page.locator('.tr-picker select')
  await selects.nth(0).selectOption(w)
  await selects.nth(1).selectOption(n)
  assert.equal(await selects.nth(2).inputValue(),'NO_LEFT')
  await page.locator('.tr-picker').getByText('确认').click()
  const banned = await read()
  assert.deepEqual(banned.links,[east])
  assert.deepEqual(banned.rows,{
    [west]:[true,['LEFT','STRAIGHT'],[east]], [other(e)]:[false,[],[]],
    [first(n)]:[false,[],[]], [other(s)]:[false,[],[]],
  })
  await page.getByTitle('删除限制').click()
  assert.deepEqual(await read(),manual)
  await key('Control+z')
  assert.deepEqual(await read(),banned)
  for (const [k,expected] of [['Control+z',manual],['Control+z',auto],['Control+y',manual],['Control+y',banned]]) {
    await key(k)
    assert.deepEqual(await read(),expected)
  }
  await page.getByTitle('检查规则').click()
  const issue = text => page.locator('.val-item').filter({hasText:text})
  assert.equal(await issue('无允许出口').count(),3)
  assert.equal(await issue('与手动箭头冲突').count(),1)
  await issue('与禁转冲突').getByText('定位').click()
  const focus = page.locator('.approach.focused')
  assert.equal(await focus.getAttribute('data-lane'),west)
  assert.match(await focus.innerText(),/禁转/)
  await reopenRoads(page,4)
  assert.deepEqual(await read(),banned)
  await page.getByTitle('检查规则').click()
  await issue('无允许出口').filter({hasText:other(e)}).getByText('定位').click()
  assert.equal(await focus.getAttribute('data-lane'),other(e))
  await page.getByTitle('检查规则').click()
  await issue('无可达进口').filter({hasText:north}).getByText('定位').click()
  assert.equal(await focus.getAttribute('data-lane'),north)
  assert.deepEqual(errors,[])
})

test('T01: one-way arm only appears as destination, reverse approach survives reload', async t => {
  const {page, click, segments, key, errors} = await drawingFixture(t)
  await click(-80,0)
  await click(0,0)
  await segments(1)
  await click(0,70)
  await segments(2)
  await key('v')
  await click(-40,0)
  const [w,s] = await page.evaluate(()=>[...road.segments.keys()])
  await page.locator('.toggle-editor-btn').click()
  const panel = page.locator('.cross-section-editor')
  await panel.locator('.lane-editor select').first().selectOption('BACKWARD')
  await panel.locator('.one-way input').check()
  await panel.locator('.apply-btn').click()
  await page.waitForFunction(id=>road.getLanesBySegment(id).every(l=>l.direction==='BACKWARD'),w)
  const read = () => page.evaluate(() => {
    const [j] = rules.movements.junctions.values()
    return [[...j.outgoing.keys()].sort(), [...j.incoming.values()].map(r=>[r.lane.id,r.directions,r.exits])]
  })
  const exits = [w+':lane:0',w+':lane:1',s+':lane:0'].sort()
  const from = s+':lane:1'
  assert.deepEqual(await read(),[exits,[[from,[],[]]]])
  await key('g')
  await click(0,0)
  const selects = page.locator('.tr-picker select')
  assert.deepEqual(await selects.first().locator('option').evaluateAll(items=>items.map(o=>o.value)),[s])
  await page.locator('.tr-picker').getByText('取消').click()
  await key('l')
  for (const to of [w+':lane:0',w+':lane:1']) {
    await page.mouse.click(...await lanePoint(page,from))
    await page.mouse.click(...await lanePoint(page,to))
  }
  const result = [exits,[[from,['LEFT'],[w+':lane:0',w+':lane:1']]]]
  assert.deepEqual(await read(),result)
  await key('Control+z')
  assert.deepEqual(await read(),[exits,[[from,['LEFT'],[w+':lane:0']]]])
  await key('Control+y')
  await reopenRoads(page,2)
  assert.deepEqual(await read(),result)
  assert.deepEqual(errors,[])
})

test('T02 D44: invalid speed rolls back, vehicle filter, bus preset, marking and split', async t => {
  const {page, click, segments, errors} = await openEditor(t)
  const key = k => page.keyboard.press(k)
  await key('v')
  await click(.4,.5)
  const row = page.locator('.rule-row').first()
  const speed = row.locator('input[type=number]')
  const change = async value => { await speed.fill(value); await speed.blur() }
  const pointer = () => page.evaluate(()=>editor.historyPointer)
  const start = await pointer()
  for (const value of ['121','','4']) {
    await change(value)
    assert.equal(await speed.inputValue(),'50')
    assert.equal(await pointer(),start)
  }
  const vehicle = type => row.locator('input[value='+type+']')
  const allowed = () => row.locator('.vehicles input:checked').evaluateAll(xs=>xs.map(x=>x.value))
  const bus = row.getByLabel('公交专用')
  const select = row.locator('select')
  const read = () => page.evaluate(()=>[...rules.laneRestrictions.values()])
  const states = [await read()]
  const step = async action => {
    await action()
    await page.evaluate(()=>document.activeElement.blur())
    states.push(await read())
    assert.equal(await pointer(),start+states.length-1)
  }
  await step(()=>change('35'))
  await step(()=>vehicle('TRUCK').uncheck())
  assert.deepEqual(await allowed(),['CAR','BUS','BIKE','TRAM'])
  await step(()=>bus.check())
  assert.deepEqual(await allowed(),['BUS'])
  await vehicle('BUS').click()
  assert.deepEqual(await allowed(),['BUS'])
  await step(()=>bus.uncheck())
  assert.deepEqual(await allowed(),['CAR','BUS','TRUCK','BIKE','TRAM'])
  await step(()=>bus.check())
  await step(()=>vehicle('CAR').check())
  assert.equal(await bus.isChecked(),false)
  for (const marking of ['SOLID_WHITE','DASHED_YELLOW','SOLID_YELLOW','NONE','DASHED_WHITE','DOUBLE_SOLID_YELLOW']) {
    await step(()=>select.selectOption(marking))
    const [r] = await read()
    assert.equal(r.markingType,marking)
    assert.equal(r.allowLeftChange,!marking.includes('SOLID'))
    assert.equal(r.allowRightChange,r.allowLeftChange)
    const [decal, baseVertices] = await page.evaluate(()=>[
      world.children.filter(o=>o.name.startsWith('marking:')).length,
      world.children.filter(o=>o.userData.isRoadMarking).map(o=>o.geometry.attributes.position.count),
    ])
    assert.equal(decal,Number(marking!=='NONE'))
    assert.equal(baseVertices.length,1,'only outer white lines remain underneath')
  }
  for (const state of states.slice(0,-1).reverse()) {
    await key('Control+z')
    assert.deepEqual(await read(),state)
  }
  for (const state of states.slice(1)) {
    await key('Control+y')
    assert.deepEqual(await read(),state)
  }
  await row.getByText('恢复断面默认').click()
  assert.deepEqual(await read(),[])
  assert.equal(await speed.inputValue(),'50')
  assert.equal(await page.evaluate(()=>world.children.filter(o=>o.userData.isRoadMarking).length),2)
  await key('Control+z')
  assert.deepEqual(await read(),states.at(-1))
  await page.getByText('城市主干路（含公交车道）').click()
  await key('u')
  await click(.4,.5)
  await page.waitForFunction(()=>road.lanes.size===4)
  const upgraded = await read()
  assert.ok(upgraded[0].laneId.endsWith(':lane:1'))
  await key('d')
  await click(.5,.25)
  await click(.5,.75)
  await segments(4)
  await key('Escape')
  await key('v')
  const verify = async () => {
    const split = await read()
    assert.equal(split.length,2)
    for (const r of split) {
      assert.ok(r.laneId.endsWith(':lane:1'))
      assert.deepEqual(r,{...states.at(-1)[0],laneId:r.laneId})
    }
    const input = await page.evaluate(()=>rules.simulationInput(sim.odMatrix,sim.vehicleMix).rules.ruleSets
      .flatMap(s=>s.laneRestrictions.map(x=>x.restriction)))
    assert.equal(input.filter(r=>r.speedLimit===35).length,2)
    assert.ok(input.filter(r=>r.speedLimit===35).every(r=>r.markingType==='SOLID_DOUBLE_YELLOW'))
  }
  await verify()
  await key('Control+z')
  await segments(1)
  assert.deepEqual(await read(),upgraded)
  await key('Control+z')
  assert.deepEqual(await read(),states.at(-1))
  await key('Control+y')
  await key('Control+y')
  await segments(4)
  await verify()
  await reopenRoads(page,4)
  await verify()
  assert.deepEqual(errors,[])
})

test('T02 D44: dedicated lanes have matching defaults in the panel and simulation', async t => {
  const {page,click,errors} = await openEditor(t)
  await page.getByText('城市主干路（含公交车道）').click()
  await page.keyboard.press('u')
  await click(.4,.5)
  await page.waitForFunction(()=>road.lanes.size===4)
  await page.keyboard.press('v')
  await click(.4,.5)
  const input = await page.evaluate(()=>rules.simulationInput(sim.odMatrix,sim.vehicleMix).rules.ruleSets
    .flatMap(s=>s.laneRestrictions.map(x=>x.restriction.allowedVehicleTypes)))
  const all = ['CAR','BUS','TRUCK','BIKE','TRAM']
  assert.deepEqual(input,[['BUS'],all,all,['BUS']])
  assert.deepEqual(await page.locator('.rule-row').evaluateAll(rows=>rows.map(row=>
    [...row.querySelectorAll('.vehicles input:checked')].map(x=>x.value))),input)
  assert.equal(await page.evaluate(()=>rules.laneRestrictions.size),0)
  assert.deepEqual(errors,[])
})

test('U76 D103: remove just the selected signal and undo the full actuated plan',async t=>{
  const {page,key,click,segments,errors}=await drawingFixture(t)
  await click(-110,0)
  await click(-20,0)
  await segments(1)
  await click(20,0)
  await segments(2)
  await click(110,0)
  await segments(3)
  await key('t')
  await click(-20,0)
  await click(20,0)
  await click(-20,0)
  const map=page.locator('.signal-map')
  await map.locator('.lamp').first().click()
  await page.getByLabel('信控策略').selectOption('ACTUATED')
  await page.getByRole('button',{name:'添加传感器'}).click()
  await page.locator('.step-card').getByLabel('传感器 1').check()
  const state=()=>page.evaluate(()=>({
    lights:[...rules.trafficLights.values()],roads:[...road.segments.keys()],lanes:[...road.lanes.keys()],
    nodes:[...road.nodes.values()].map(n=>[n.id,n.controlMode]),
    models:world.children.filter(o=>o.children.some(c=>c.name==='signal-lenses')).length,
  }))
  const before=await state()
  assert.equal(before.lights.length,2)
  const target=before.lights[0]
  assert.equal(target.steps[0].sensorBindings.length,1)
  const after={...before,lights:[before.lights[1]],models:1,
    nodes:before.nodes.map(([id,mode])=>[id,id===target.nodeId?'NONE':mode])}
  await key('Delete')
  assert.equal(await page.locator('.delete-dialog[open]').count(),0,'signal deletion must not open the road deletion dialog')
  assert.deepEqual(await state(),after)
  await key('Backspace')
  assert.equal(await page.locator('.delete-dialog[open]').count(),0)
  await key('Control+z')
  assert.deepEqual(await state(),before)
  await key('Control+y')
  assert.deepEqual(await state(),after)
  await key('Control+z')
  await map.getByRole('button',{name:'删除信号灯'}).click()
  assert.deepEqual(await state(),after)
  await key('Control+z')
  await key('v')
  await page.locator('.light-editor').getByRole('button',{name:'删除信号灯'}).click()
  assert.deepEqual(await state(),after)
  await key('t')
  await click(-20,0)
  const added=await state()
  assert.equal(added.lights.length,2)
  assert.notEqual(added.lights[1].id,target.id)
  await key('Control+z')
  await key('Control+z')
  assert.deepEqual(await state(),before)
  assert.deepEqual(errors,[])
})

test('U75: edit a hand-drawn T junction by lane and step, replay, rotate and reopen',async t=>{
  const {page,key,click,segments,errors}=await drawingFixture(t)
  await key('q')
  await click(-80,0)
  await click(80,0)
  await segments(1)
  await click(0,-80)
  await click(0,0)
  await segments(3)
  await key('t')
  await click(0,0)
  const light=()=>page.evaluate(()=>[...rules.trafficLights.values()][0])
  const lamps=page.locator('.lamp')
  await lamps.first().waitFor()
  assert.equal(await lamps.count(),3)
  await page.getByText('俯视路口',{exact:true}).click()
  const west=page.locator('.signal-arm').filter({hasText:'西侧驶入'}).locator('.lamp')
  const id=await west.getAttribute('data-lane')
  assert.match(await west.getAttribute('aria-label'),/无有效出口/)
  await west.click()
  assert.deepEqual((await light()).steps[0].greenLanes,[id])
  await key('Control+z')
  await key('l')
  const north=await page.evaluate(()=>[...road.segments.values()].find(s=>s.centerLine[0].y===-80).id+':lane:1')
  for (const target of [id,north]) await page.mouse.click(...await lanePoint(page,target))
  await key('t')
  await click(0,0)
  await west.hover()
  await page.waitForFunction(()=>document.querySelector('.routes [data-from]'))
  assert.match(await page.locator('.explanation').innerText(),/西侧.*至/)
  await west.click()
  const first=await light()
  assert.deepEqual(first.steps[0].greenLanes,[id])
  assert.ok(await page.locator('.step-card .lane-chip[data-lane="'+id+'"] input').isChecked())
  await page.getByLabel('地图新增步阶').click()
  await page.waitForFunction(()=>document.querySelector('.phase-bar select').selectedIndex===1)
  await page.getByLabel('地图放行方向').selectOption('LEFT')
  await page.waitForFunction(()=>document.querySelector('.step-card.preview .prop-row select')?.value==='LEFT')
  await west.click()
  const edited=await light()
  assert.equal(edited.steps[1].greenLanes.length,1)
  assert.equal(edited.currentStepIndex,first.currentStepIndex)
  await key('Control+z')
  await key('Control+z')
  await key('Control+z')
  assert.deepEqual(await light(),first)
  for (let i=0;i<3;i++) await key('Control+y')
  assert.deepEqual(await light(),edited)
  await page.getByLabel('地图步阶').selectOption(first.steps[0].id)
  await page.mouse.move(1,1)
  await page.locator('.three-viewport').screenshot({path:'e2e/.cache/u75/tee.png'})
  const x=(await west.boundingBox()).x
  await page.evaluate(()=>{viewCamera.position.set(0,80,-30);viewCamera.lookAt(0,0,0)})
  await page.waitForFunction(x=>[...document.querySelectorAll('.signal-arm')].find(s=>s.innerText.includes('西侧'))
    .querySelector('.lamp').getBoundingClientRect().x>x+80,x)
  await key('Escape')
  assert.equal(await lamps.count(),0)
  await reopenRoads(page,3)
  await key('t')
  await click(0,0)
  await lamps.first().waitFor()
  assert.deepEqual(await light(),edited)
  assert.deepEqual(errors,[])
})

test('U75 D118: narrow Bayi signal cards leave all twelve exit arrows visible',async t=>{
  const {page,click,key,errors}=await drawingFixture(t)
  await loadInterchange(page,'bayi')
  await key('t')
  await page.evaluate(()=>{
    viewCamera.position.set(-83,100,260.01)
    viewCamera.lookAt(-83,0,260)
  })
  await click(-83,260)
  const map=page.locator('.signal-map')
  await page.setViewportSize({width:1024,height:768})
  await map.getByText('俯视路口').click()
  const links=await page.evaluate(()=>JSON.parse(projectStore.exportToJson()).ruleData.ruleSets
    .find(s=>s.nodeId==='wanyi-west-junction').laneConnectors)
  assert.equal(links.length,12)
  assert.equal(await map.locator('.lamp').count(),4)
  for (const from of new Set(links.map(c=>c.fromLaneId))) {
    await map.locator('.lamp[data-lane="'+from+'"]').hover()
    for (const {toLaneId:to} of links.filter(c=>c.fromLaneId===from)) {
      const arrow=map.locator('g[data-from="'+from+'"][data-to="'+to+'"] path[marker-end]')
      assert.ok(await arrow.evaluate(path=>{
        const tip=path.getPointAtLength(path.getTotalLength()).matrixTransform(path.getScreenCTM())
        const bounds=path.closest('.signal-map').getBoundingClientRect()
        return tip.x>bounds.left && tip.x<bounds.right && tip.y>bounds.top && tip.y<bounds.bottom &&
          !document.elementFromPoint(tip.x,tip.y)?.closest('.signal-arm,.phase-bar')
      }),from+' → '+to)
    }
  }
  assert.deepEqual(errors,[])
})

test('U75: signal icons and routes match a multilevel junction and ignore the deck',async t=>{
  const {page,click,key,errors}=await drawingFixture(t)
  await page.setViewportSize({width:1660,height:930})
  await key('v')
  await page.getByTitle('项目资源').click()
  page.once('dialog',d=>d.accept())
  await page.locator('.asset-load-btn').filter({hasText:'中式高架'}).click()
  await page.waitForFunction(()=>road.segments.has('viaduct'))
  await key('t')
  await click(0,0)
  const map=page.locator('.signal-map')
  await map.waitFor()
  await map.getByText('俯视路口').click()
  const steps=await page.evaluate(()=>[...rules.trafficLights.values()][0].steps)
  assert.equal(await map.locator('.signal-arm').count(),4)
  assert.equal(await map.locator('.lamp').count(),14)
  for (const step of steps) {
    await page.getByLabel('地图步阶').selectOption(step.id)
    await page.waitForFunction(id=>document.querySelector('.step-card.preview')?.dataset.step===id,step.id)
    assert.deepEqual((await map.locator('.lamp[aria-pressed=true]').evaluateAll(els=>els.map(el=>el.dataset.lane))).sort(),
      [...step.greenLanes].sort())
  }
  const entry=map.locator('[data-segment="under_w"]')
  await entry.locator('.lamp[data-lane="under_w:lane:5"]').hover()
  await page.waitForFunction(()=>document.querySelector('.routes [data-from="under_w:lane:5"]'))
  assert.match(await map.locator('.explanation').innerText(),/左转至北侧/)
  await page.screenshot({path:'e2e/.cache/u75/viaduct.png'})
  await entry.getByText('全关').click()
  assert.equal(await entry.locator('.lamp[aria-pressed=true]').count(),0)
  await entry.getByText('全开').click()
  assert.equal(await entry.locator('.lamp[aria-pressed=true]').count(),1)
  await page.locator('.step-card').first().locator('.map-step').click()
  assert.equal(await page.getByLabel('地图步阶').inputValue(),steps[0].id)
  await page.mouse.move(10,10)
  await page.locator('.three-viewport').screenshot({path:'e2e/.cache/u75/through.png'})
  assert.deepEqual(errors,[])
})

test('T03: reject invalid timings, share, unbind and remove a sensor atomically', async t => {
  const {page,click,key,segments,errors} = await drawingFixture(t)
  await click(-80,0)
  await click(0,0)
  await segments(1)
  await click(0,60)
  await segments(2)
  await key('t')
  await click(0,0)
  const read = ()=>page.evaluate(()=>[...rules.trafficLights.values()][0])
  const strategy = page.getByLabel('信控策略')
  const steps = page.locator('.step-card')
  const sensors = page.locator('.sensor-card')
  const add = page.getByRole('button',{name:'添加传感器'})
  await strategy.selectOption('ACTUATED')
  await page.locator('.add-step-btn').click()
  await add.click()
  for (let i=0;i<2;i++) {
    await steps.nth(i).locator('.lane-chip').nth(i).click()
    await steps.nth(i).getByLabel('传感器 1').check()
  }
  const shared = await read()
  assert.deepEqual(shared.steps.map(s=>s.sensorBindings),Array(2).fill([{sensorId:shared.sensors[0].id,extensionSeconds:3}]))
  for (const [label,value] of [['最小绿灯',31],['最大绿灯',9],['黄灯',1.1],['全红',''],
    ['全红',5.5],['检测长度',0],['延长',-1]]) {
    const field = page.locator('.light-editor').getByLabel(label).first()
    const before = await field.inputValue()
    await field.fill(String(value))
    await field.blur()
    assert.equal(await field.inputValue(),before)
    assert.deepEqual(await read(),shared)
  }
  await key('Control+z')
  assert.deepEqual((await read()).steps[1].sensorBindings,[])
  await key('Control+y')
  assert.deepEqual(await read(),shared)
  await steps.first().getByLabel('传感器 1').uncheck()
  assert.deepEqual((await read()).steps[0].sensorBindings,[])
  await key('Control+z')
  await strategy.selectOption('FIXED')
  assert.deepEqual(await read(),{...shared,strategy:'FIXED'})
  await strategy.selectOption('ACTUATED')
  await add.click()
  const both = await read()
  await sensors.first().getByText('删除').click()
  assert.deepEqual((await read()).sensors,[both.sensors[1]])
  assert.deepEqual((await read()).steps.map(s=>s.sensorBindings),[[],[]])
  await key('Control+z')
  assert.deepEqual(await read(),both)
  await key('Control+y')
  await key('Control+z')
  await steps.first().locator('.step-remove').click()
  assert.deepEqual((await read()).steps,[both.steps[1]])
  assert.equal(await page.locator('.step-remove').count(),0)
  await key('Control+z')
  assert.deepEqual(await read(),both)
  await reopenRoads(page,2)
  assert.deepEqual(await read(),both)
  assert.deepEqual(errors,[])
})

test('T03: same controller from node and T, crossing phases and precise navigation', async t => {
  const {page,click,key,segments,errors} = await drawingFixture(t)
  await key('q')
  await click(-80,0)
  await click(80,0)
  await segments(1)
  await click(0,-60)
  await click(0,60)
  await segments(4)
  const [{id:hub}] = await junctions(page)
  const [west,east,north,south] = await page.evaluate(() => {
    const all = [...road.segments.values()]
    return [all.find(r=>r.centerLine[0].x===-80),all.find(r=>r.centerLine.at(-1).x===80),
      all.find(r=>r.centerLine[0].y===-60),all.find(r=>r.centerLine.at(-1).y===60)].map(r=>r.id+':lane:0')
  })
  await key('l')
  for (const id of [west,east,north,south]) await page.mouse.click(...await lanePoint(page,id))
  await key('v')
  await click(0,0)
  await page.getByLabel('控制方式').selectOption('TRAFFIC_LIGHT')
  await page.evaluate(()=>document.activeElement.blur())
  const ids = ()=>page.evaluate(()=>[...rules.trafficLights.keys()])
  const initial = await ids()
  assert.equal(initial.length,1)
  await key('t')
  await click(0,0)
  assert.deepEqual(await ids(),initial)
  const cards = page.locator('.step-card')
  assert.equal(await cards.count(),1)
  const lane = (i,id)=>cards.nth(i).locator('.lane-chip[data-lane="'+id+'"]')
  assert.equal(await cards.first().locator('.lane-chip').count(),4)
  assert.equal(await lane(0,east).count(),0)
  await lane(0,west).click()
  await page.locator('.add-step-btn').click()
  await lane(1,north).click()
  const read = ()=>page.evaluate(id=>rules.simulationInput(sim.odMatrix,sim.vehicleMix).rules.ruleSets
    .find(s=>s.nodeId===id).trafficLight,hub)
  const clean = await read()
  assert.deepEqual(clean.steps.map(s=>s.greenLanes),[[west],[north]])
  await lane(1,west).click()
  await page.getByTitle('检查规则').click()
  const issue = text=>page.locator('.val-item').filter({hasText:text})
  assert.equal(await issue('均设为绿灯').count(),1)
  await issue('交叉放行').getByText('定位').click()
  assert.equal(await page.locator('.step-card.focused').getAttribute('data-step'),clean.steps[1].id)
  await lane(1,west).click()
  await page.getByTitle('检查规则').click()
  assert.equal(await issue(/交叉放行|均设为绿灯/).count(),0)
  await reopenRoads(page,4)
  assert.deepEqual(await read(),clean)
  await key('v')
  await click(0,0)
  assert.equal(await cards.count(),2)
  // U06 同一进口可在独立步阶内重复选择，两个方向互斥。
  const direction = i => cards.nth(i).getByLabel('放行方向')
  await direction(0).selectOption('THROUGH')
  await direction(1).selectOption('LEFT')
  await lane(1,west).click()
  await page.getByTitle('检查规则').click()
  assert.equal(await issue(/交叉放行|均设为绿灯/).count(),0)
  const split = await read()
  assert.deepEqual(split.steps.map(s=>s.movement),['THROUGH','LEFT'])
  await reopenRoads(page,4)
  assert.deepEqual(await read(),split)
  assert.deepEqual(errors,[])
})

test('T02 D44: crosswalk by arm, legacy ID, yield, roundabout and stable signal history', async t => {
  const {page,click,key,segments,errors} = await drawingFixture(t)
  await key('q')
  await click(-80,0)
  await click(80,0)
  await segments(1)
  await click(0,-60)
  await click(0,60)
  await segments(4)
  const [{id:hub}] = await junctions(page)
  await page.evaluate(nodeId=>rules.addCrosswalk({id:'old-east',nodeId,position:'EAST',isActive:true}),hub)
  await key('v')
  await click(0,0)
  const east = page.getByLabel('东',{exact:true})
  const north = page.getByLabel('北',{exact:true})
  const mode = page.getByLabel('控制方式')
  const read = () => page.evaluate(id=>{
    const set = rules.simulationInput(sim.odMatrix,sim.vehicleMix).rules.ruleSets.find(s=>s.nodeId===id)
    const decals = world.children.filter(o=>o.name.startsWith('crosswalk:'+id+':')).map(o=>{
      const p = o.geometry.attributes.position
      return [o.name.split(':').at(-1), (p.getX(0)+p.getX(1))/2, (p.getZ(0)+p.getZ(1))/2]
    })
    return {control:road.nodes.get(id).controlMode,mode:set.nodeControlMode,light:set.trafficLight?.id,
      enabled:set.crosswalkEnabled,ids:set.crosswalks.map(c=>c.id),decals}
  },hub)
  assert.equal(await east.isChecked(),true)
  const states = [await read()]
  const step = async action=>{
    await action()
    await page.evaluate(()=>document.activeElement.blur())
    const state = await read()
    assert.equal(state.control,state.mode)
    assert.equal(state.enabled,state.ids.length>0)
    assert.equal(state.decals.length,state.ids.length)
    states.push(state)
  }
  assert.ok(states[0].decals[0][1]>0)
  await step(()=>east.uncheck())
  assert.deepEqual(states.at(-1).ids,[])
  await step(()=>north.check())
  assert.ok(states.at(-1).decals[0][2]<0)
  for (const value of ['YIELD','TRAFFIC_LIGHT','ROUNDABOUT','NONE','YIELD']) {
    await step(()=>mode.selectOption(value))
    assert.equal(states.at(-1).mode,value)
    assert.equal(Boolean(states.at(-1).light),value==='TRAFFIC_LIGHT')
  }
  for (const state of states.slice(0,-1).reverse()) {
    await key('Control+z')
    assert.deepEqual(await read(),state)
  }
  for (const state of states.slice(1)) {
    await key('Control+y')
    assert.deepEqual(await read(),state)
  }
  await reopenRoads(page,4)
  assert.deepEqual(await read(),states.at(-1))
  assert.deepEqual(errors,[])
})

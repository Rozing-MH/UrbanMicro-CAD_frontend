import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { legacyCentury, upgradeCentury } from '../../Backend/scripts/catalog.mjs'
import { projectChecks, scene } from './project-checks.mjs'
import { runRuleTest } from './rule-browser.mjs'

const normal = {width:1510,height:910}
const windowEnd = process.argv.includes('--first-window') ? 5 : 25
const button = (page,name)=>page.getByRole('button',{name,exact:true})

async function draw(page,{click,key,ready}) {
  await page.getByText('默认双车道').click()
  assert.equal(await page.getByText(/以下横断面格式无效/).count(),0)
  const center = [-40,0]
  // 五岔和相邻丁字。先画穿过两处的主路，再从已有节点向外画支路。
  let count = 0
  for (const path of [
    [[-155,0],center,[45,0],[155,0]], [center,[-40,-110]], [center,[-110,95]],
    [center,[15,95]], [[45,0],[45,-110]],
  ]) {
    await key('d')
    await click(...path[0])
    for (const p of path.slice(1)) {
      await click(...p)
      await ready(++count)
    }
    await key('Escape')
    await key('v')
  }
  await button(page,'环境').click()
  await page.getByLabel('区域名称').fill('双路口街区')
  await click(105,70)
  await key('v')
  const {exits,throughLane} = await page.evaluate(()=>{
    const [a,b,c,d,e,f,g] = road.segments.values()
    const targets = {}
    function connect(from,i,to,j) {
      const source = road.getLanesBySegment(from.id)[i]
      const target = road.getLanesBySegment(to.id)[j]
      const anchor = (s,k)=>road.nodes.get(k?s.startNodeId:s.endNodeId).position
      rules.addLaneConnector({id:'link-'+source.id,fromLaneId:source.id,toLaneId:target.id,
        fromAnchor:anchor(from,i),toAnchor:anchor(to,1-j)})
      targets[source.id] = target.id
    }
    connect(a,0,b,0)
    connect(b,1,a,1)
    connect(d,1,e,0)
    connect(e,1,f,0)
    connect(f,1,d,0)
    connect(b,0,c,0)
    connect(c,1,b,1)
    connect(g,1,c,0)
    sim.setODMatrix({pairs:[{fromNodeId:a.startNodeId,toNodeId:c.endNodeId,volumePerHour:720}]})
    sim.setVehicleMix({ratios:[{type:'CAR',ratio:1}]})
    return {exits:targets,throughLane:road.getLanesBySegment(b.id)[0].id}
  })
  await key('t')
  await click(45,0)
  const through = page.locator('.signal-map .lamp[data-lane="'+throughLane+'"]')
  if (await through.getAttribute('aria-pressed')==='false') await through.click()
  assert.equal(await through.getAttribute('aria-pressed'),'true')
  await key('v')
  await click(-125,-90)
  await key('t')
  await click(...center)
  const map = page.locator('.signal-map')
  await page.setViewportSize({width:1024,height:768})
  await map.getByText('俯视路口').click()
  await page.waitForFunction(()=>document.querySelectorAll('.signal-arm .lamp').length===5)
  for (const lamp of await map.locator('.lamp').all()) {
    const id = await lamp.getAttribute('data-lane')
    await lamp.hover()
    const label = await lamp.getAttribute('aria-label')
    assert.match(label,/至.+ 道/)
    assert.equal(await map.locator('.explanation').innerText(),label)
    const path = map.locator('g[data-from="'+id+'"][data-to="'+exits[id]+'"] path[marker-end]')
    // 水平直行线的包围框高度为零，按实际路径长度、箭头落点及遮挡判断。
    assert.ok(await path.evaluate(p=>{
      const length = p.getTotalLength()
      const end = p.getPointAtLength(length).matrixTransform(p.getScreenCTM())
      const bounds = p.closest('.signal-map').getBoundingClientRect()
      return length>0 && end.x>bounds.left && end.x<bounds.right && end.y>bounds.top && end.y<bounds.bottom &&
        !document.elementFromPoint(end.x,end.y)?.closest('.signal-arm,.phase-bar')
    }),label)
    const before = await lamp.getAttribute('aria-pressed')
    await lamp.click()
    assert.equal(await lamp.getAttribute('aria-pressed'),String(before!=='true'))
    await lamp.click()
    assert.equal(await lamp.getAttribute('aria-pressed'),before)
  }
  await page.screenshot({path:'Frontend/e2e/.cache/u77e/five.png'})
  await page.setViewportSize(normal)
  await page.getByLabel('信控策略').selectOption('ACTUATED')
  await page.getByRole('button',{name:'添加传感器'}).click()
  await page.locator('.step-card').first().getByLabel('传感器 1').check()
  await key('v')
}

async function speed(page,value) {
  await page.evaluate(()=>road.selectSegment(road.segments.keys().next().value))
  const input = page.locator('.rule-row input[type=number]').first()
  await input.fill(String(value))
  await input.blur()
  assert.equal(await input.inputValue(),String(value))
}

async function edit(page,{key,click,current},drawn) {
  const before = await current()
  await speed(page,31)
  const middle = await current()
  assert.notDeepEqual(middle,before)
  if (drawn) {
    await key('t')
    await click(-40,0)
    await button(page.locator('.signal-map'),'删除信号灯').click()
  } else await speed(page,32)
  const after = await current()
  assert.notDeepEqual(after,middle)
  if (drawn) {
    const lights = data=>data.ruleData.ruleSets.flatMap(s=>s.trafficLight?[s.trafficLight]:[])
    const first = lights(before).find(light=>light.sensors.length)
    assert.equal(first.steps[0].sensorBindings.length,1)
    assert.equal(lights(before).length,2)
    assert.deepEqual(lights(after),lights(before).filter(light=>light.id!==first.id))
    assert.deepEqual(after.topologyData.environment.areas.map(a=>a.name),['双路口街区'])
  }
  for (const [shortcut,expected] of [['z',middle],['z',before],['y',middle],['y',after]]) {
    await key('Control+'+shortcut)
    assert.deepEqual(await current(),expected)
  }
  await key('v')
}

async function archive(page,saved) {
  const download = async name=>{
    const [item] = await Promise.all([page.waitForEvent('download'),button(page,name).click()])
    return readFile(await item.path())
  }
  // 真实 Worker 推进到结窗后一秒，避免把在采窗口混入归档。
  await page.evaluate(()=>{window.nowMs=0; performance.now=()=>window.nowMs})
  await page.getByTitle('开始仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='RUNNING')
  await page.evaluate(end=>{window.nowMs=(end+1)*1000},windowEnd)
  await page.waitForFunction(end=>sim.currentTime===end+1,windowEnd)
  await page.getByTitle('导出与归档').click()
  const panel = page.getByRole('dialog',{name:'评估导出与归档'})
  await panel.waitFor()
  await panel.getByRole('status').waitFor({state:'hidden'})
  const track = await download('车辆轨迹 CSV')
  const metrics = await download('评估指标 CSV')
  const rows = track.toString().trim().split('\n').slice(1)
  const prefix = [saved.id,saved.version,windowEnd-5,windowEnd,''].join(',')
  assert.ok(rows.length && rows.every(line=>line.startsWith(prefix)))
  const send = page.waitForResponse(r=>r.url().endsWith('/reports/export'))
  await button(panel,'导出 PDF 并归档').click()
  const response = await send
  if (!response.ok()) throw Error(response.status()+' '+await response.text())
  assert.equal((await response.body()).subarray(0,5).toString(),'%PDF-')
  const body = response.request().postDataJSON()
  assert.equal(body.heatmapConfig.windowEnd,windowEnd)
  assert.equal(body.laneMetrics.length,saved.topologyData.lanes.length)
  assert.equal(body.flightLineData.options.seed,1972)
  assert.deepEqual(body.flightLineData.options,saved.ruleData.simulation)
  assert.equal(body.flightLineData.samples.length,rows.length)
  assert.ok(body.flightLineData.samples.every(p=>p.time>windowEnd-5 && p.time<=windowEnd))
  await panel.locator('.entry').waitFor()
  await button(panel,'关闭').click()
  await page.getByTitle('重置仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='IDLE')
  return {track,metrics,body}
}

async function verifyArchive(page,saved,{track,metrics,body},guest,drawn) {
  const [list,detail] = await page.evaluate(async id=>{
    const {reportApi} = await import('/src/api/reportApi.ts')
    const list = await reportApi.list(id)
    const {default:client} = await import('/src/api/client.ts')
    return [list,(await client.get('/reports/'+list.items[0].id)).data.data]
  },saved.id)
  assert.equal(list.total,1)
  const report = list.items[0]
  assert.equal(report.projectVersion,saved.version)
  assert.equal(report.windowEnd,windowEnd)
  const {averageDelay,delaySamples} = body.flightLineData.stats
  const grade = await page.evaluate(async delay=>{
    const {delayToLOS} = await import('/src/types/evaluation.ts')
    return delay==null ? null : delayToLOS(delay)
  },averageDelay)
  assert.equal(report.networkLOS ?? null,grade)
  assert.equal(report.averageDelay ?? null,averageDelay)
  assert.equal(delaySamples===0,grade===null)
  if (windowEnd===5) assert.equal(delaySamples,0)
  if (drawn && windowEnd===25) assert.deepEqual([delaySamples,averageDelay,grade],[1,0,'A'])
  assert.equal(report.trajectoryCount,body.flightLineData.samples.length)
  assert.deepEqual(detail.flightLineData,body.flightLineData)
  assert.deepEqual(detail.laneMetrics,body.laneMetrics)
  await page.getByTitle('导出与归档').click()
  const panel = page.getByRole('dialog',{name:'评估导出与归档'})
  const entry = panel.locator('.entry')
  await entry.waitFor()
  async function read(name) {
    const [item] = await Promise.all([page.waitForEvent('download'),button(entry,name).click()])
    return readFile(await item.path())
  }
  assert.deepEqual(await read('轨迹 CSV'),track)
  assert.deepEqual(await read('指标 CSV'),metrics)
  assert.equal((await read('下载 PDF')).subarray(0,5).toString(),'%PDF-')
  const project = 'projects/'+saved.id
  for (const path of [project,project+'/snapshots',project+'/snapshots/'+saved.version,
    'reports?projectId='+saved.id,...['','/download','/download-pdf'].map(s=>'reports/'+report.id+s)]) {
    const response = await page.request.get(new URL('/api/'+path,page.url()).href,{headers:guest})
    assert.equal(response.status(),404,path)
  }
  console.log('Archive v'+report.projectVersion,'end',windowEnd,'samples',report.trajectoryCount,
    'signal samples',delaySamples,'LOS',grade ?? 'unrated')
}

await runRuleTest('U77-E 手绘街区',async(initial,initialChecks,errors,sql)=>{
  let page = initial, checks = initialChecks
  const base = new URL('/',page.url())
  const other = {username:'u77e_guest',password:randomUUID()}
  const auth = action=>page.request.post(new URL('api/auth/'+action,base).href,{data:other})
  assert.equal((await auth('register')).status(),200)
  const login = await auth('login')
  assert.equal(login.status(),200)
  const guest = {Authorization:'Bearer '+(await login.json()).data.token}
  const context = await initial.context().browser().newContext({
    viewport:normal,storageState:await initial.context().storageState(),
  })
  const reopen = async (id,n)=>{
    await page.close()
    page = await context.newPage()
    page.on('pageerror',err=>errors.push(err.message))
    page.on('dialog',dialog=>dialog.accept())
    page.setDefaultTimeout(15000)
    checks = projectChecks(page)
    await page.goto(new URL('editor/'+id,base).href)
    await checks.ready(n)
  }
  for (const [name,n] of [['drawn',7],['bayi',69],['century',39],['legacy',26]]) {
    console.log('Case',name)
    const drawn = name==='drawn'
    if (drawn) await draw(page,checks)
    else {
      const created = await checks.api('','POST',{name:'U77-E '+name})
      await reopen(created.id,0)
      if (name==='legacy') sql("UPDATE prj_template SET snapshot_data='"+JSON.stringify(legacyCentury)+
        "'::jsonb WHERE snapshot_data->>'key'='builtin:century' AND user_id IS NULL")
      assert.ok(await page.evaluate(key=>projectStore.loadFromTemplate(key),
        name==='bayi'?'builtin:bayi':'builtin:century'))
      await checks.ready(n)
    }
    const id = await page.evaluate(()=>projectStore.currentProject.id)
    const path = '/'+id
    let old
    if (name==='legacy') {
      const seed = await checks.current()
      delete seed.ruleData.simulation
      old = await checks.api(path+'/snapshot','PUT',{...seed,baseVersion:1})
      sql(upgradeCentury)
      await reopen(id,n)
      assert.deepEqual(await checks.api(path),old)
      assert.equal(await page.evaluate(()=>projectStore.usesLegacyDefaults),true)
      await speed(page,33)
    }
    const first = await checks.save()
    assert.ok(first.ruleData.simulation.runtime)
    await reopen(id,n)
    assert.deepEqual(await checks.current(),scene(first))
    await edit(page,checks,drawn)
    const second = await checks.save()
    assert.equal(second.version,first.version+1)
    await reopen(id,n)
    assert.deepEqual(await checks.current(),scene(second))
    const history = async()=>{
      const list = await checks.api(path+'/snapshots')
      const expected = [second,first,...(old?[old]:[])]
      assert.equal(list.total,expected.length)
      assert.deepEqual(list.records.map(r=>r.version),expected.map(s=>s.version))
      for (const s of expected) assert.deepEqual(scene(await checks.api(path+'/snapshots/'+s.version)),scene(s))
      return list.records
    }
    const records = await history()
    const result = await archive(page,second)
    await page.getByTitle('历史版本').click()
    const row = page.locator('.snapshot-item').filter({hasText:'v'+first.version})
    await button(row,'加载到本地').click()
    await page.locator('.dirty-dot').waitFor()
    assert.deepEqual(await checks.current(),scene(first))
    assert.deepEqual(await checks.api(path),second)
    const restored = await checks.api(path+'/snapshots/'+records[1].id+'/restore?baseVersion='+second.version,'POST')
    assert.equal(restored.version,second.version+1)
    assert.deepEqual(scene(restored),scene(first))
    assert.deepEqual(await history(),records)
    await reopen(id,n)
    assert.deepEqual(await checks.current(),scene(first))
    await speed(page,34)
    const edited = await checks.save()
    assert.equal(edited.version,restored.version+1)
    assert.notDeepEqual(scene(edited),scene(first))
    await reopen(id,n)
    assert.deepEqual(await checks.current(),scene(edited))
    assert.deepEqual((await checks.api(path+'/snapshots')).records.slice(1),records)
    assert.deepEqual(scene(await checks.api(path+'/snapshots/'+edited.version)),scene(edited))
    if (old) assert.deepEqual(scene(await checks.api(path+'/snapshots/'+old.version)),scene(old))
    await verifyArchive(page,second,result,guest,drawn)
    assert.deepEqual(errors,[])
    console.log(name,'OK',first.version,second.version,restored.version,edited.version)
  }
})

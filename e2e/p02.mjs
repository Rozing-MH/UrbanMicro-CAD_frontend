import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { runProjectTest } from './project-browser.mjs'

async function register(page, base, name) {
  await page.goto(base + 'login')
  await page.locator('.tab').last().click()
  await page.locator('input[type=text]').fill(name)
  await page.locator('input[type=email]').fill(name + '@example.invalid')
  await page.locator('input[type=password]').fill(randomUUID())
  await page.locator('.submit-btn').click()
  await page.getByText('+ 新建项目').waitFor()
}

function client(page) {
  return async (path, method = 'GET', body, status = 200, reason = /./) => {
    const response = await page.evaluate(async ({path, method, body}) => {
      const {default: api} = await import('/src/api/client.ts')
      const res = await api.request({url: '/projects' + path, method, data: body, validateStatus: () => true})
      return {status: res.status, code: res.data.code, message: res.data.message, data: res.data.data}
    }, {path, method, body})
    assert.equal(response.status, status, method + ' ' + path + ' ' + response.status + ' ' + response.message)
    assert.equal(response.code, status)
    if (status !== 200) assert.match(response.message, reason)
    return response.data
  }
}

function scene({topologyData, ruleData}) {
  return {topologyData, ruleData}
}

await runProjectTest(async (page, base, sql) => {
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const api = client(page)
  const ready = n => page.waitForFunction(n => window.point && projectStore.currentProject && road.segments.size === n, n)
  const current = async () => scene(await page.evaluate(() => readScene()))
  const save = async () => {
    const pending = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/snapshot'))
    await page.keyboard.press('Control+s')
    const response = await pending
    assert.equal(response.status(), 200)
    await page.locator('.dirty-dot').waitFor({state:'hidden'})
    return (await response.json()).data
  }
  const draw = async (start, end, count) => {
    await page.keyboard.press('v')
    await page.keyboard.press('d')
    for (const coords of [start, end]) {
      const p = await page.evaluate(([x,y]) => point(x,y), coords)
      await page.mouse.move(...p)
      await page.mouse.click(...p)
    }
    await ready(count).catch(async e => {
      console.log(await page.evaluate(() => [road.segments.size, road.drawingContext.state,
        document.querySelector('.tool-btn.active')?.title, document.querySelector('.toast')?.textContent]))
      throw e
    })
    await page.keyboard.press('Escape')
    await page.keyboard.press('v')
  }
  await register(page, base, 'p02_owner')
  await page.getByText('+ 新建项目').click()
  await page.getByPlaceholder('例：东城区改造方案').fill('P02 原工程')
  const description = '测'.repeat(1000)
  await page.getByPlaceholder('方案简介').fill(description)
  await page.locator('.confirm-btn').click()
  await ready(0)
  await page.getByText('默认双车道').click()
  await draw([0,0], [100,0], 1)
  await page.evaluate(() => {
    const [s] = road.segments.values()
    sim.setODMatrix({pairs:[{fromNodeId:s.startNodeId,toNodeId:s.endNodeId,volumePerHour:300}]})
  })
  const original = await save()
  assert.equal(original.description, description)
  const id = '/' + original.id
  const history = await api(id + '/snapshots')
  assert.equal(history.total, 1)
  const snap = history.records[0]
  const unchanged = async () => {
    assert.deepEqual(await api(id), original)
    assert.deepEqual(await api(id + '/snapshots'), history)
    assert.deepEqual(scene(await api(id + '/snapshots/' + snap.version)), scene(original))
  }
  await draw([50,-50], [50,50], 4)
  const edited = await current()
  await page.getByTitle('另存为').click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('input').fill(original.name)
  await dialog.getByText('另存并打开').click()
  await dialog.getByRole('alert').filter({hasText:/名称已被使用.*409/}).waitFor()
  await page.locator('.dirty-dot').waitFor()
  assert.deepEqual(await current(), edited)
  await dialog.locator('input').fill('P02 副本')
  await dialog.getByText('另存并打开').click()
  await page.locator('.project-name').filter({hasText:'P02 副本'}).waitFor()
  await ready(4)
  assert.deepEqual(await current(), edited)
  const copy = '/' + new URL(page.url()).pathname.split('/').at(-1)
  assert.notEqual(id, copy)
  assert.equal((await api(copy)).description, description)
  const copied = await api(copy + '/snapshots')
  assert.equal(copied.total, 1)
  assert.notEqual(copied.records[0].id, snap.id)
  await api(copy + '/snapshots/' + snap.id + '/restore', 'POST', undefined, 404)
  await draw([0,60], [30,60], 5)
  await save()
  assert.equal((await api(copy + '/snapshots')).total, 2)
  await unchanged()
  console.log('Unsaved edits copied, independent IDs, histories and subsequent save OK')

  const second = await page.context().browser().newPage()
  try {
    await register(second, base, 'p02_other')
    const other = client(second)
    assert.equal((await other('')).total, 0)
    const own = await other('', 'POST', {name: original.name})
    assert.notEqual(own.ownerId, original.ownerId)
    assert.deepEqual((await other('')).records.map(p => p.id), [own.id])
    for (const [path, method, body] of [
      ['', 'GET'], ['', 'PUT', {name:'其他'}], ['', 'DELETE'],
      ['/snapshot', 'PUT', edited], ['/save-as', 'POST', {name:'副本', snapshot:edited}],
      ['/snapshots', 'GET'], ['/snapshots/' + snap.version, 'GET'], ['/snapshots/' + snap.id + '/restore', 'POST'],
    ]) await other(id + path, method, body, 404, /工程不存在/)
    assert.equal((await other('')).total, 1)
    assert.equal((await api('')).total, 2)
    await unchanged()
    console.log('Two accounts, all eight ownership checks OK')
  } finally {
    await second.close()
  }

  await api('', 'POST', {name:original.name}, 409, /名称已被使用/)
  await api('/bad-id', 'GET', undefined, 400, /格式/)
  await api('', 'POST', {name:'x'.repeat(101)}, 400, /100/)
  await api('', 'POST', {name:'  '}, 400, /不能为空/)
  await api(id, 'PUT', {name:'P02 副本'}, 409, /名称/)
  await api(id + '/snapshot', 'PUT', {...edited, description:'测'.repeat(201)}, 400, /200/)
  for (const [change, message] of [
    [s => { s.topologyData = [] }, /topologyData/],
    [s => { s.ruleData = null }, /ruleData|规则/],
    [s => s.topologyData.nodes.push(s.topologyData.nodes[0]), /重复/],
    [s => { s.topologyData.segments[0].endNodeId = 'gone' }, /节点|端点/],
    [s => { s.topologyData.lanes[0].segmentId = 'gone' }, /车道/],
    [s => { s.topologyData.halfEdges[0].twinId = 'gone' }, /半边/],
    [s => { s.ruleData.ruleSets = [{}] }, /nodeId/],
    [s => { s.ruleData = {laneConnectors:[{id:'c',fromLaneId:'gone',toLaneId:s.topologyData.lanes[0].id}]} }, /连接器引用/],
    [s => { s.ruleData = {trafficLights:[{id:'tl',nodeId:s.topologyData.nodes[0].id,
      sensors:[],steps:[{greenLanes:['gone'],sensorBindings:[]}]}]} }, /相位车道/],
    [s => { s.ruleData = {trafficLights:[{id:'tl',nodeId:s.topologyData.nodes[0].id,
      sensors:[],steps:[{greenLanes:[],sensorBindings:[{sensorId:'gone'}]}]}]} }, /相位传感器/],
    [s => { s.ruleData.odConfig.pairs[0].fromNodeId = 'gone' }, /OD/],
    [s => { s.ruleData.odConfig.vehicleMix.ratios = [] }, /车型/],
    [s => { s.topologyData.padding = 'x'.repeat(1999999) }, /过大/],
  ]) {
    const bad = structuredClone(edited)
    change(bad)
    await api(id + '/snapshot', 'PUT', bad, 400, message)
  }
  await api(id + '/snapshot', 'PUT', {...edited, padding:'测'.repeat(701000)}, 413, /请求体过大/)
  await unchanged()
  await page.evaluate(() => projectStore.updateProjectMeta({description:'测'.repeat(701000)}))
  await page.keyboard.press('Control+s')
  await page.getByRole('alert').filter({hasText:/2100000 字节/}).waitFor()
  await page.evaluate(description => projectStore.updateProjectMeta({description}), description)
  await page.evaluate(() => {
    sim.setODMatrix({pairs:[{fromNodeId:'gone',toNodeId:'',volumePerHour:300}]})
    projectStore.markDirty()
  })
  await page.keyboard.press('Control+s')
  await page.getByRole('alert').filter({hasText:/OD 端点.*400/}).waitFor()
  await page.locator('.dirty-dot').waitFor()
  assert.equal((await api(copy + '/snapshots')).total, 2)
  await page.evaluate(pairs => sim.setODMatrix({pairs}), edited.ruleData.odConfig.pairs)
  await save()
  console.log('Structure, references, description, 2M chars, 2.1MB, UI reason and retry OK')

  sql("CREATE SEQUENCE p02_fault; ALTER TABLE prj_snapshot ADD CONSTRAINT p02_failure CHECK (CASE WHEN description='fail-copy' THEN nextval('p02_fault') < 0 ELSE true END)")
  await api(id + '/save-as', 'POST', {name:'失败副本', snapshot:{...edited,description:'fail-copy'}}, 500)
  assert.equal(sql('SELECT is_called FROM p02_fault'), 't')
  assert.equal(sql('SELECT count(*) FROM prj_project'), '3')
  await unchanged()
  console.log('Forced copy insert failure rolled back both tables')

  const legacy = await api('', 'POST', {name:'旧版'})
  const old = '/' + legacy.id
  const first = await api(old + '/snapshot', 'PUT', {...scene(original), baseVersion:1, description:'测'.repeat(200)})
  await api(old + '/snapshot', 'PUT', {...edited, baseVersion:first.version})
  const [latest, earlier] = (await api(old + '/snapshots')).records
  sql(`UPDATE prj_snapshot SET snapshot_data=jsonb_build_object(
       'topology', ((snapshot_data->'topologyData') - 'lanes' - 'halfEdges') #- '{segments,0,centerLine}',
       'rules', jsonb_build_object('trafficLights','[]'::jsonb,'odConfig',snapshot_data->'ruleData'->'odConfig'))
       WHERE id='${earlier.id}';`)
  sql(`UPDATE prj_snapshot SET snapshot_data=jsonb_set(snapshot_data, '{ruleData,odConfig,pairs,0,toNodeId}', '"gone"') WHERE id='${latest.id}'`)
  const previous = await api(old)
  await api(old + '/snapshots/' + latest.version, 'GET', undefined, 400, /OD/)
  await api(old + '/snapshots/' + latest.id + '/restore?baseVersion=' + previous.version, 'POST', undefined, 400, /OD/)
  assert.deepEqual(await api(old), previous)
  const historical = await api(old + '/snapshots/' + first.version)
  assert.deepEqual(historical.ruleData.trafficLights, [])
  await api(old + '/snapshots/' + earlier.id + '/restore?baseVersion=' + previous.version, 'POST')
  await page.goto(base + 'editor' + old)
  await ready(1)
  assert.deepEqual(await current(), scene(original))
  const migrated = await save()
  assert.deepEqual(scene(migrated), scene(original))
  assert.deepEqual(await api(old + '/snapshots/' + first.version), historical)
  console.log('Legacy keys, flat rules, rebuilt lanes and edges, damaged history rejected OK')

  for (let i = 0; i < 18; i++) await api('', 'POST', {name:'列表 ' + i})
  await page.getByTitle('退出编辑器').click()
  await page.getByText(/共 21 项/).waitFor()
  assert.equal(await page.locator('.project-card').count(), 20)
  await page.getByText('下一页').click()
  await page.getByText(original.name, {exact:true}).click()
  await ready(1)
  assert.deepEqual(await current(), scene(original))
  await page.getByTitle('退出编辑器').click()
  const card = page.locator('.project-card').filter({hasText:'P02 副本'})
  await card.hover()
  page.once('dialog', d => d.dismiss())
  await card.getByTitle('删除项目').click()
  assert.equal((await api(copy)).name, 'P02 副本')
  page.once('dialog', d => d.accept())
  await card.getByTitle('删除项目').click()
  await card.waitFor({state:'detached'})
  assert.equal((await api('')).total, 20)
  await api(copy, 'GET', undefined, 404)
  await api(copy + '/snapshots', 'GET', undefined, 404)
  await api(copy + '/snapshots/' + copied.records[0].id + '/restore', 'POST', undefined, 404)
  await unchanged()
  await api('', 'POST', {name:'P02 副本'}, 409, /已删除/)
  assert.deepEqual(errors, [])
  console.log('21 projects, second page reopen, delete cancellation and confirmation OK')

  const limit = '/' + (await api('', 'POST', {name:'容量边界'})).id
  const topologyData = {nodes:[], segments:[], padding:''}
  const ruleData = {ruleSets:[]}
  const size = 2000000 - JSON.stringify(topologyData).length - JSON.stringify(ruleData).length
  topologyData.padding = 'x'.repeat(size)
  const full = await api(limit + '/snapshot', 'PUT', {topologyData, ruleData, baseVersion:1})
  assert.equal(full.topologyData.padding.length, size)
  topologyData.padding += 'x'
  await api(limit + '/snapshot', 'PUT', {topologyData, ruleData}, 400, /过大/)
  assert.equal((await api(limit)).version, full.version)
  assert.equal((await api(limit+'/snapshots/'+full.version)).topologyData.padding.length, size)
  console.log('Exact 2000000 accepted, 2000001 rejected, previous snapshot readable')
})

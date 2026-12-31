import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { runProjectTest } from './project-browser.mjs'
import { projectChecks, scene } from './project-checks.mjs'

async function exercise(page, base, sql) {
  // D98：用未预先放行的页面端口覆盖同源注册，同时确保代理没有放开异源请求。
  assert.ok(!['5173','5177'].includes(new URL(base).port))
  const foreign = await page.request.post(base+'api/auth/register', {
    headers: {Origin:'https://external.invalid'}, data:{},
  })
  assert.equal(foreign.status(),403)
  assert.match(await foreign.text(),/Invalid CORS request/)
  page.setDefaultTimeout(12000)
  const errors = []
  const failures = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('response', r => {
    if (r.status() >= 400) failures.push([r.request().method(),new URL(r.url()).pathname,r.status()])
  })
  const {key, click, ready, current, save, api, history} = projectChecks(page)
  await page.goto(base + 'login')
  await page.locator('.tab').last().click()
  await page.locator('input[type=text]').fill('p01_user')
  await page.locator('input[type=email]').fill('p01@example.invalid')
  await page.locator('input[type=password]').fill(randomUUID())
  await page.locator('.submit-btn').click()
  await page.getByText('+ 新建项目').click()
  await page.getByPlaceholder('例：东城区改造方案').fill('P01 正向限速')
  await page.getByRole('button',{name:'创建',exact:true}).click()
  await ready(0)
  const id = '/' + new URL(page.url()).pathname.split('/').at(-1)
  const initial = await api(id)
  console.log('Created', initial.version)
  sql(`
    INSERT INTO sys_user (username,password_hash) VALUES ('p01_other','unused');
    INSERT INTO prj_template (name,category,snapshot_data,user_id)
    SELECT username,'CUSTOM','{"profile":{"id":"test"}}',id FROM sys_user;
    INSERT INTO prj_template (name,category,snapshot_data) VALUES ('shared','DIAMOND','{"topology":{}}');
  `)
  const templates = path => page.evaluate(async path => {
    const {default: client} = await import('/src/api/client.ts')
    return (await client.get(path)).data.data.map(t => t.name).sort()
  },path)
  assert.deepEqual(await templates('/templates'),['p01_user','shared'])
  assert.deepEqual(await templates('/templates?category=CUSTOM'),['p01_user'])
  assert.deepEqual(await templates('/templates/assets'),['p01_user','shared'])
  await page.getByText('默认双车道').click()
  await key('d')
  await click(0,0)
  await click(100,0)
  await ready(1)
  await click(160,0)
  await ready(2)
  await key('Escape')
  await key('v')
  await click(30,0)
  const speed = page.locator('.rule-row input[type=number]').first()
  await speed.fill('30')
  await speed.blur()
  await page.waitForFunction(() => rules.laneRestrictions.size === 1)
  const {a,b,tail} = await page.evaluate(() => {
    const [ab,bc] = road.segments.values()
    const laneId = ab.id + ':lane:0'
    const nodeId = ab.endNodeId
    road.setLaneArrow({laneId,nodeId,allowedDirections:['STRAIGHT'],isManualOverride:true})
    rules.addLaneConnector({id:'lc',fromLaneId:laneId,toLaneId:bc.id+':lane:0',fromAnchor:{x:99,y:0},toAnchor:{x:101,y:0}})
    rules.addTurnRestriction({nodeId,fromSegmentId:ab.id,toSegmentId:bc.id,restriction:'NO_LEFT'})
    road.updateNode(nodeId,{controlMode:'TRAFFIC_LIGHT'})
    rules.addTrafficLight({id:'tl',nodeId,strategy:'FIXED',currentStepIndex:0,timeInCurrentStep:0,
      sensors:[{id:'det',laneId,detectionZoneLength:5}],
      steps:[{id:'phase',greenLanes:[laneId],minGreenTime:10,maxGreenTime:20,yellowTime:2,allRedTime:1,sensorBindings:[]}]})
    sim.setODMatrix({pairs:[{fromNodeId:ab.startNodeId,toNodeId:nodeId,volumePerHour:600}]})
    sim.setVehicleMix({ratios:[{type:'CAR',ratio:.7},{type:'BUS',ratio:.3}]})
    return {a:ab.startNodeId,b:nodeId,tail:bc.id}
  })
  function check(data, split) {
    const {segments,lanes,nodes,halfEdges,laneArrows} = data.topologyData
    const {ruleSets,odConfig} = data.ruleData
    assert.equal(nodes.length,split ? 6 : 3)
    assert.equal(segments.length,split ? 5 : 2)
    assert.equal(lanes.length,2*segments.length)
    assert.equal(halfEdges.length,2*segments.length)
    for (const segment of segments) {
      assert.deepEqual(lanes.filter(l => l.segmentId === segment.id).map(l => l.direction).sort(),['BACKWARD','FORWARD'])
    }
    if (split) {
      const hub = nodes.find(n => n.connectedSegmentIds.length === 4)
      assert.deepEqual(hub.position,{x:50,y:0})
    }
    const host = segments.filter(s => s.startNodeId === a || s.endNodeId === b)
    assert.equal(host.length,split ? 2 : 1)
    assert.equal(host.reduce((sum,s) => sum+s.length,0),100)
    const forward = host.map(s => s.id+':lane:0')
    assert.deepEqual(ruleSets.flatMap(s => s.laneRestrictions.map(l => [l.laneId,l.restriction.speedLimit])).sort(),
      forward.map(id => [id,30]).sort())
    for (const id of forward) assert.equal(lanes.find(l=>l.id===id).direction,'FORWARD')
    assert.equal(ruleSets.flatMap(s => s.laneConnectors).length,1)
    assert.equal(ruleSets.filter(s => s.trafficLight).length,1)
    const incoming = host.find(s => s.endNodeId === b).id
    const lane = incoming+':lane:0'
    const set = ruleSets.find(s => s.nodeId===b)
    assert.deepEqual(laneArrows.map(x => [x.laneId,x.nodeId]),[[lane,b]])
    assert.deepEqual(set.laneConnectors.map(x => [x.fromLaneId,x.toLaneId]),[[lane,tail+':lane:0']])
    assert.deepEqual(set.turnRestrictions.map(x => [x.fromSegmentId,x.toSegmentId]),[[incoming,tail]])
    assert.deepEqual(set.trafficLight.steps[0].greenLanes,[lane])
    assert.equal(set.trafficLight.sensors[0].laneId,lane)
    assert.deepEqual(odConfig.pairs,[{fromNodeId:a,toNodeId:b,volumePerHour:600}])
    assert.deepEqual(odConfig.vehicleMix.ratios,[{type:'CAR',ratio:.7},{type:'BUS',ratio:.3}])
  }
  const v1 = await save()
  assert.ok(v1.version > initial.version)
  check(v1,false)
  await key('d')
  await click(50,-50)
  await click(50,50)
  await ready(5)
  await key('Escape')
  const v2 = await save()
  assert.ok(v2.version > v1.version)
  check(v2,true)
  await page.reload()
  await ready(5)
  assert.deepEqual(await current(),scene(v2))
  const records = await history(id,v1,v2)
  await page.getByTitle('历史版本').click()
  const row = page.locator('.snapshot-item').filter({hasText:'v'+v1.version})
  let prompt
  page.once('dialog',d => { prompt = d.message(); return d.accept() })
  await row.getByRole('button',{name:'加载到本地'}).click()
  await ready(2)
  assert.match(prompt,/服务器上的工程保持不变/)
  await page.getByText(/已加载 .* 到本地，尚未保存到服务器/).waitFor()
  await page.locator('[title=未保存修改]').waitFor()
  assert.deepEqual(await current(),scene(v1))
  assert.deepEqual(await api(id),v2)
  console.log('Local V1 dirty, server still V2')
  page.once('dialog',d => d.accept())
  await page.reload()
  await ready(5)
  assert.deepEqual(await current(),scene(v2))

  const other = '/' + (await api('','POST',{name:'P01 独立恢复'})).id
  const before = await api(other+'/snapshot','PUT',{...scene(v1),baseVersion:1})
  const after = await api(other+'/snapshot','PUT',{...scene(v2),baseVersion:before.version})
  assert.ok(after.version > before.version)
  assert.deepEqual(scene(before),scene(v1))
  assert.deepEqual(scene(after),scene(v2))
  const [,first] = await history(other,before,after)
  assert.notEqual(first.id,records[1].id)
  const restored = await api(other+'/snapshots/'+first.id+'/restore?baseVersion='+after.version,'POST')
  assert.equal(restored.version,after.version+1)
  assert.deepEqual(scene(restored),scene(v1))
  await history(other,before,after)
  assert.deepEqual(await api(other),restored)
  await page.goto(base+'editor'+other)
  await ready(2)
  assert.deepEqual(await current(),scene(v1))
  await key('d')
  await click(50,-50)
  await click(50,50)
  await ready(5)
  await key('Escape')
  const edited = await save()
  assert.ok(edited.version > restored.version)
  check(edited,true)
  await page.reload()
  await ready(5)
  assert.deepEqual(await current(),scene(edited))
  console.log('Restored',restored.version,'then edited',edited.version)

  // Fail the insert after the project UPDATE. A validation failure before UPDATE cannot prove rollback.
  // The sequence survives rollback and proves the write reached the forced fault.
  sql("CREATE SEQUENCE p01_fault; ALTER TABLE prj_snapshot ADD CONSTRAINT p01_failure CHECK (CASE WHEN description='p01-fail' THEN nextval('p01_fault') < 0 ELSE true END)")
  await api(id+'/snapshot','PUT',{...scene(v1),baseVersion:v2.version,description:'p01-fail'},500)
  assert.equal(sql('SELECT is_called FROM p01_fault'),'t')
  assert.deepEqual(await api(id),v2)
  assert.deepEqual(await history(id,v1,v2),records)
  const repeated = await save()
  assert.equal(repeated.version,edited.version+1)
  assert.deepEqual(scene(repeated),scene(edited))
  assert.deepEqual(scene(await api(other+'/snapshots/'+edited.version)),scene(edited))
  assert.deepEqual(scene(await api(other+'/snapshots/'+before.version)),scene(v1))
  assert.deepEqual(scene(await api(other+'/snapshots/'+after.version)),scene(v2))
  assert.deepEqual(failures,[['PUT','/api/projects'+id+'/snapshot',500]])
  assert.deepEqual(errors,[])
  const counts = sql('SELECT p.version, count(*) FROM prj_project p JOIN prj_snapshot s ON p.id=s.project_id GROUP BY p.id ORDER BY p.version')
  assert.deepEqual(counts.split(/\r?\n/),[v2.version+'|2',repeated.version+'|4'])
  console.log('Rollback and repeat save OK, project versions / snapshot counts:',counts)
}

await runProjectTest(exercise, 5178)

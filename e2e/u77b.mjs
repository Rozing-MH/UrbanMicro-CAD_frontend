import assert from 'node:assert/strict'
import { runRuleTest } from './rule-browser.mjs'
import { projectChecks, scene } from './project-checks.mjs'

await runRuleTest('U77-B 并发保存', async (page, { ready, save, api }, errors, sql) => {
  await page.evaluate(() => projectStore.loadFromTemplate('builtin:cross', 6))
  await ready(4)
  const first = await save()
  const path = '/' + first.id
  const other = await page.context().browser().newPage({ storageState: await page.context().storageState() })
  await other.goto(page.url())
  await projectChecks(other).ready(4)
  await other.evaluate(() => projectStore.updateProjectMeta({ description: '窗口二草稿' }))
  await page.evaluate(() => projectStore.updateProjectMeta({ description: '窗口一' }))
  const latest = await save()
  const result = await other.evaluate(async () => {
    try { await projectStore.saveProject() } catch (e) { return e.message }
    return '过期保存成功'
  })
  console.log(result, (await api(path)).version, (await api(path)).description, (await api(path + '/snapshots')).total)
  assert.match(result, /409/)
  assert.deepEqual(await api(path), latest)
  assert.equal(await other.evaluate(() => projectStore.isDirty), true)
  const copy = await other.evaluate(() => projectStore.saveAs('保留窗口二'))
  assert.equal((await api('/' + copy.id)).description, '窗口二草稿')
  await other.close()

  // 两个同时到达的请求中只有一个能在锁内通过版本检查。
  const statuses = await page.evaluate(async copy => {
    const { default: client } = await import('/src/api/client.ts')
    const url = '/projects/' + copy.id
    const { data: { data: dto } } = await client.get(url)
    const send = description => client.put(url + '/snapshot', {
      topologyData: dto.topologyData, ruleData: dto.ruleData, baseVersion: copy.version, description,
    }, { validateStatus: () => true }).then(r => r.status)
    return Promise.all([send('并发一'), send('并发二')])
  }, copy)
  assert.deepEqual(statuses.sort(), [200, 409])
  assert.equal((await api('/' + copy.id)).version, copy.version + 1)
  assert.equal((await api('/' + copy.id + '/snapshots')).total, 2)
  const snapshots = (await api(path + '/snapshots')).records
  assert.equal(snapshots.length, 2)
  const historical = snapshots[1]
  const restore = path + '/snapshots/' + historical.id + '/restore?baseVersion='
  const payload = { ...scene(latest), baseVersion: latest.version }
  await api(path + '/snapshot', 'PUT', scene(latest), 400)
  await api(restore + first.version, 'POST', undefined, 409)
  const light = body => body.ruleData.ruleSets.find(set => set.trafficLight).trafficLight
  const step = body => light(body).steps[0]
  const wrongLane = payload.topologyData.lanes.find(l => {
    const seg = payload.topologyData.segments.find(s => s.id === l.segmentId)
    return (l.direction === 'FORWARD' ? seg.startNodeId : seg.endNodeId) === light(payload).nodeId
  }).id
  for (const mutate of [
    body => { light(body).strategy = 'UNKNOWN' },
    body => { step(body).minGreenTime = step(body).maxGreenTime + 1 },
    body => { step(body).greenLanes = [wrongLane] },
    body => light(body).sensors.push({ id:'s', laneId:step(body).greenLanes[0], detectionZoneLength:0 }),
    body => {
      light(body).sensors.push({ id:'s', laneId:step(body).greenLanes[0], detectionZoneLength:5 })
      step(body).sensorBindings = [{ sensorId:'s', extensionSeconds:0 }]
    },
    body => { body.topologyData.segments[0].profile.totalWidth = .1 },
    body => { body.ruleData.simulation.runtime.specs.CAR.width = 0 },
    body => { body.ruleData.simulation.runtime.speedLimit = -1 },
    ...[{ speedLimit:-1 }, { allowedVehicleTypes:['UNKNOWN'] }, { isBusOnly:true }].map(change => body => {
      const laneId = step(body).greenLanes[0]
      const segmentId = body.topologyData.lanes.find(l => l.id === laneId).segmentId
      const nodeId = body.topologyData.segments.find(s => s.id === segmentId).startNodeId
      const set = body.ruleData.ruleSets.find(s => s.nodeId === nodeId) ?? body.ruleData.ruleSets[0]
      set.laneRestrictions.push({ laneId, restriction:{ laneId, speedLimit:40, allowedVehicleTypes:['CAR'], ...change } })
    }),
    body => { body.ruleData.ruleSets.find(s => s.laneConnectors.length).laneConnectors[0].fromLaneId = wrongLane },
  ]) {
    const bad = structuredClone(payload)
    mutate(bad)
    await api(path + '/snapshot', 'PUT', bad, 400)
    await api(path + '/save-as', 'POST', { name:'无效副本', snapshot:bad }, 400)
  }
  assert.equal(sql('SELECT count(*) FROM prj_project'), '2')
  assert.equal(sql('SELECT count(*) FROM prj_snapshot'), '4')
  // 模拟升级前已写入的配时倒置。可读可修复，不能直接恢复覆盖当前工程。
  const index = payload.ruleData.ruleSets.findIndex(set => set.trafficLight)
  sql(`UPDATE prj_snapshot SET snapshot_data=jsonb_set(snapshot_data,
    '{ruleData,ruleSets,${index},trafficLight,steps,0,minGreenTime}', '121') WHERE id='${historical.id}'`)
  const old = path + '/snapshots/' + first.version
  assert.equal(step(await api(old)).minGreenTime, 121)
  await api(restore + latest.version, 'POST', undefined, 400)
  assert.deepEqual(await api(path), latest)
  await page.evaluate(() => projectStore.loadSnapshot(projectStore.currentProject.id, 2))
  await page.keyboard.press('Control+s')
  await page.getByRole('alert').filter({ hasText: 'minGreenTime' }).waitFor()
  assert.equal(await page.evaluate(() => projectStore.isDirty), true)
  assert.equal((await api(path + '/snapshots')).total, 2)
  await page.evaluate(() => {
    const file = readScene()
    const step = file.ruleData.ruleSets.find(s => s.trafficLight).trafficLight.steps[0]
    step.minGreenTime = step.maxGreenTime
    step.greenLanes = []
    file.ruleData.odConfig.pairs = [{ fromNodeId:'', toNodeId:'', volumePerHour:0 }]
    projectStore.importFromJson(JSON.stringify(file))
  })
  const fixed = await save()
  assert.equal(fixed.version, latest.version + 1)
  assert.equal(step(await api(old)).minGreenTime, 121)
  assert.equal((await api(path + '/snapshots')).total, 3)
  sql(`UPDATE prj_template SET snapshot_data=jsonb_set(
    jsonb_set(snapshot_data, '{simulation,speedLimit}', '40'), '{simulation,specs,CAR,maxSpeed}', '45')
    WHERE category='SYSTEM_CONFIG'`)
  await page.reload()
  await ready(4)
  assert.deepEqual(await projectChecks(page).current(), scene(fixed))
  const runtime = await page.evaluate(async () => {
    const { simulationDefaults } = await import('/src/types/simulation.ts')
    const sets = rules.simulationInput(sim.odMatrix, sim.vehicleMix).rules.ruleSets
    return [simulationDefaults().speedLimit, simulationDefaults().specs.CAR.maxSpeed,
      sets.flatMap(set => set.laneRestrictions)[0].restriction.speedLimit, sim.runtime.specs.CAR.maxSpeed]
  })
  assert.deepEqual(runtime, [40, 45, fixed.ruleData.simulation.runtime.speedLimit, fixed.ruleData.simulation.runtime.specs.CAR.maxSpeed])
  await page.getByTitle('开始仿真', { exact:true }).click()
  await page.waitForFunction(() => sim.state === 'RUNNING' && sim.currentTime > 0)

  // 同一十字允许先配灯再补出口。保留绿灯车道本身，只移除它的连接器。
  await page.reload()
  await ready(4)
  await page.evaluate(v => projectStore.loadSnapshot(projectStore.currentProject.id, v), latest.version)
  const draft = await projectChecks(page).current()
  const set = draft.ruleData.ruleSets.find(s => s.trafficLight)
  const lane = step(draft).greenLanes.find(id => set.laneConnectors.some(c => c.fromLaneId === id))
  assert.ok(lane)
  set.laneConnectors = set.laneConnectors.filter(c => c.fromLaneId !== lane)
  await page.evaluate(rules => {
    const file = readScene()
    file.ruleData = rules
    projectStore.importFromJson(JSON.stringify(file))
  }, draft.ruleData)
  const incomplete = await save()
  assert.deepEqual(light(incomplete), light(latest))
  assert.equal(incomplete.version, fixed.version + 1)
  await page.reload()
  await ready(4)
  assert.deepEqual(await projectChecks(page).current(), scene(incomplete))
  await page.getByTitle('检查规则').click()
  await page.locator('.val-item').filter({hasText:'进口车道 ' + lane + ' 无允许出口'}).getByText('定位').click()
  assert.equal(await page.locator('.approach.focused').getAttribute('data-lane'), lane)
  assert.deepEqual(scene(await api(path + '/snapshots/' + latest.version)), scene(latest))
  assert.equal((await api(path + '/snapshots')).total, 4)
  console.log('U77-B signal draft without exits saved, reopened and located, previous version intact')
  assert.deepEqual(errors, [])
  console.log('U77-B conflict, copy, history read, invalid writes, repair and reopen passed')
})

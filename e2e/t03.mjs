import assert from 'node:assert/strict'
import { scene } from './project-checks.mjs'
import { runRuleTest } from './rule-browser.mjs'

await runRuleTest('T03 两相位信号', async (page, {key,click,ready,save,current,history}, errors) => {
  const hub = data => data.ruleSets.find(s => s.nodeId === 'n1').trafficLight
  const read = async () => hub(await page.evaluate(()=>rules.simulationInput(sim.odMatrix,sim.vehicleMix).rules))
  const strategy = page.getByLabel('信控策略')
  const steps = page.locator('.step-card')
  const sensors = page.locator('.sensor-card')
  const edit = async (input,value) => {
    await input.fill(String(value))
    await input.blur()
  }
  const states = []
  async function change(action) {
    await action()
    await page.evaluate(()=>document.activeElement.blur())
    const state = await read()
    assert.notDeepEqual(state, states.at(-1))
    states.push(state)
  }
  async function replay() {
    for (const before of states.slice(0,-1).reverse()) {
      await key('Control+z')
      assert.deepEqual(await read(),before)
    }
    for (const after of states.slice(1)) {
      await key('Control+y')
      assert.deepEqual(await read(),after)
    }
    console.log('Replayed',states.length-1,'edits')
    states.splice(0,states.length-1)
  }
  const versions = []
  async function verify() {
    const expected = states.at(-1)
    const saved = await save()
    versions.push(saved)
    assert.deepEqual(hub(saved.ruleData),expected)
    await page.reload()
    await ready(2)
    assert.deepEqual(await current(),scene(saved))
    assert.deepEqual(await read(),expected)
    await key('v')
    await click(0,0)
    assert.equal(await strategy.inputValue(),expected.strategy==='FIXED_TIMING'?'FIXED':'ACTUATED')
    assert.equal(await steps.count(),2)
    assert.equal(await sensors.count(),expected.sensors.length)
    assert.deepEqual(errors,[])
  }

  await page.getByTitle('项目资源').click()
  await page.locator('.category-select').selectOption('CUSTOM')
  await page.locator('.asset-load-btn').filter({hasText:'2+4潮汐断面'}).click()
  await page.waitForFunction(()=>road.lanes.size===12 && projectStore.isDirty)
  states.push(await read())
  await key('t')
  await change(()=>click(0,0))
  const lanes = ['s1:lane:2','s2:lane:3']
  assert.equal(await steps.first().locator('.lane-chip').count(),8)
  await change(()=>page.locator('.add-step-btn').click())
  for (const [i,id] of lanes.entries()) {
    await change(()=>steps.nth(i).locator('.lane-chip[data-lane="'+id+'"]').click())
  }
  const times = [15,45,2.5,0]
  for (const [i,label] of ['最小绿灯','最大绿灯','黄灯','全红'].entries()) {
    await change(()=>edit(steps.first().getByLabel(label),times[i]))
  }
  const fixed = await read()
  assert.equal(fixed.strategy,'FIXED_TIMING')
  assert.deepEqual(fixed.steps.map(s=>s.greenLanes),lanes.map(id=>[id]))
  assert.deepEqual(fixed.steps[0],{id:fixed.steps[0].id,greenLanes:[lanes[0]],minGreenTime:15,
    maxGreenTime:45,yellowTime:2.5,allRedTime:0,sensorBindings:[]})
  await replay()
  await verify()

  await change(()=>steps.first().getByLabel('放行方向').selectOption('THROUGH'))
  await change(()=>steps.last().getByLabel('放行方向').selectOption('LEFT'))
  await change(()=>steps.last().locator('.lane-chip[data-lane="'+lanes[0]+'"]').click())
  const directional = await read()
  assert.deepEqual(directional.steps.map(s=>s.movement),['THROUGH','LEFT'])
  assert.deepEqual(directional.steps[1].greenLanes,[lanes[1],lanes[0]])
  await change(()=>strategy.selectOption('ACTUATED'))
  await change(()=>page.getByRole('button',{name:'添加传感器'}).click())
  await change(()=>sensors.locator('select').selectOption(lanes[1]))
  await change(()=>edit(sensors.getByLabel('检测长度'),12.5))
  for (let i=0;i<2;i++) {
    await change(()=>steps.nth(i).getByLabel('传感器 1').check())
    await change(()=>edit(steps.nth(i).getByLabel('延长'),i+4))
  }
  const actuated = await read()
  const sensorId = actuated.sensors[0].id
  assert.deepEqual(actuated,{...fixed,strategy:'SENSOR_ACTUATED',
    sensors:[{id:sensorId,laneId:lanes[1],detectionZoneLength:12.5}],
    steps:directional.steps.map((step,i)=>({...step,sensorBindings:[{sensorId,extensionSeconds:i+4}]}))})
  await replay()
  await verify()
  assert.equal(await steps.first().getByLabel('放行方向').inputValue(),'THROUGH')
  assert.equal(await steps.last().getByLabel('放行方向').inputValue(),'LEFT')
  assert.equal(await sensors.locator('select').inputValue(),lanes[1])
  assert.equal(await sensors.getByLabel('检测长度').inputValue(),'12.5')
  for (let i=0;i<2;i++) assert.equal(await steps.nth(i).getByLabel('延长').inputValue(),String(i+4))
  await history('/'+versions[0].id,...versions)
  console.log('T03 OK')
})

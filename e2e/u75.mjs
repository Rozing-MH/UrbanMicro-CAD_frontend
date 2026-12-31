import assert from 'node:assert/strict'
import { scene } from './project-checks.mjs'
import { runRuleTest } from './rule-browser.mjs'

await runRuleTest('U75 十字路口配时',async(page,{key,click,ready,current,save,history},errors)=>{
  await page.evaluate(()=>projectStore.loadFromTemplate('builtin:cross',6))
  await ready(4)
  const map = page.locator('.signal-map')
  const enter = async()=>{
    await key('t')
    await click(0,0)
    await map.getByText('俯视路口').click()
    await page.waitForFunction(()=>document.querySelectorAll('.signal-arm .lamp').length===12)
  }
  await enter()
  const before = await current()
  const steps = before.ruleData.ruleSets.find(s=>s.trafficLight).trafficLight.steps
  const select = page.getByLabel('地图步阶')
  await select.selectOption(steps[1].id)
  assert.deepEqual(await current(),before)
  const id = steps[1].greenLanes[0]
  const lamp = map.locator('.lamp[data-lane="'+id+'"]')
  const chip = page.locator('.step-card').nth(1).locator('.lane-chip[data-lane="'+id+'"]')
  await page.waitForFunction(id=>document.querySelector('.step-card.preview')?.dataset.step===id,steps[1].id)
  await lamp.click()
  assert.equal(await chip.locator('input').isChecked(),false)
  await page.waitForFunction(id=>world.getObjectByName('signal-lenses').userData.heads
    .filter(h=>h.laneId===id).every(h=>h.active===0),id)
  const first = await save()
  await page.reload()
  await ready(4)
  assert.deepEqual(await current(),scene(first))
  await enter()
  await chip.click()
  assert.equal(await select.inputValue(),steps[1].id)
  await page.waitForFunction(id=>world.getObjectByName('signal-lenses').userData.heads
    .some(h=>h.laneId===id && h.left && h.active===2),id)
  await lamp.hover()
  assert.match(await map.locator('.explanation').innerText(),/左转至/)
  await page.mouse.move(1,1)
  await page.locator('.three-viewport').screenshot({path:'Frontend/e2e/.cache/u75/cross.png'})
  // 侧栏重新勾选时按操作顺序追加车道。仿真和存取则必须逐项保留这次编辑后的顺序。
  const restored = await current()
  steps[1].greenLanes = [...steps[1].greenLanes.slice(1),id]
  assert.deepEqual(restored,before)
  await page.getByTitle('开始仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='RUNNING')
  assert.equal(await map.count(),0)
  await page.locator('.controls .ctrl-btn').nth(2).click()
  await page.waitForFunction(()=>sim.state==='IDLE')
  assert.deepEqual(await current(),restored)
  const second = await save()
  await page.reload()
  await ready(4)
  assert.deepEqual(await current(),scene(second))
  await history('/'+first.id,first,second)
  assert.deepEqual(errors,[])
  console.log('U75 cross: phase preview, lane editing, signal models, Worker and two versions verified')
})

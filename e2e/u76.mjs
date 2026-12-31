import assert from 'node:assert/strict'
import { runRuleTest } from './rule-browser.mjs'
import { scene } from './project-checks.mjs'

await runRuleTest('U76 删除信号灯',async(page,{key,click,ready,current,save,history},errors)=>{
  await page.evaluate(()=>projectStore.loadFromTemplate('builtin:cross',6))
  await ready(4)
  const first = await save()
  const expected = structuredClone(scene(first))
  const set = expected.ruleData.ruleSets.find(s=>s.trafficLight)
  assert.ok(set.laneConnectors.length && set.trafficLight.steps.length>1)
  const node = expected.topologyData.nodes.find(n=>n.id===set.nodeId)
  await key('t')
  await click(node.position.x,node.position.y)
  const map = page.locator('.signal-map')
  await map.getByText('俯视路口').click()
  await page.mouse.move(1,1)
  await page.locator('.three-viewport').screenshot({path:'Frontend/e2e/.cache/u76/remove.png'})
  await map.getByRole('button',{name:'删除信号灯'}).click()
  node.controlMode = set.nodeControlMode = 'NONE'
  set.trafficLight = null
  assert.deepEqual(await current(),expected)
  assert.equal(await map.count(),0)
  assert.equal(await page.evaluate(()=>!!world.getObjectByName('signal-lenses')),false)
  await key('Control+z')
  assert.deepEqual(await current(),scene(first))
  await key('Control+y')
  assert.deepEqual(await current(),expected)
  const second = await save()
  await page.reload()
  await ready(4)
  assert.deepEqual(await current(),expected)
  assert.equal(await page.evaluate(()=>rules.trafficLights.size),0)
  await history('/'+first.id,first,second)
  assert.deepEqual(errors,[])
  console.log('U76 only the controller and its control mode changed, both versions verified')
})

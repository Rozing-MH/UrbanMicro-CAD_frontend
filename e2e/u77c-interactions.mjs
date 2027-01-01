import assert from 'node:assert/strict'
import { runRuleTest } from './rule-browser.mjs'
import { scene } from './project-checks.mjs'

await runRuleTest('U77-C 同形十字路口',async(page,{key,click,ready,current,save,history},errors)=>{
  const map = page.locator('.signal-map')
  const verify = async reopened=>{
    await key('t')
    await click(0,0)
    await map.locator('.lamp').first().waitFor()
    const before = await current()
    const {nodes,segments,lanes} = before.topologyData
    assert.equal(nodes.length,5)
    assert.equal(lanes.length,8)
    assert.ok(segments.every(s=>s.profile.id==='painted-2lane' && Math.abs(s.length-100)<.001))
    assert.equal(await map.locator('.lamp').count(),4)
    await key('Delete')
    await key('Backspace')
    await map.waitFor({state:'hidden'})
    assert.equal(await page.locator('.delete-dialog[open]').count(),0)
    const removed = await current()
    assert.deepEqual(removed.topologyData.segments,segments)
    assert.deepEqual(removed.topologyData.lanes,lanes)
    assert.equal(removed.topologyData.nodes.length,5)
    assert.ok(!removed.ruleData.ruleSets.some(set=>set.trafficLight))
    await key('Control+z')
    assert.deepEqual(await current(),before)
    await key('Control+y')
    assert.deepEqual(await current(),removed)
    await key('Control+z')
    assert.deepEqual(await current(),before)

    await page.getByRole('button',{name:'环境',exact:true}).click()
    if (reopened) {
      await page.getByLabel('选择手绘区域').selectOption({label:'北岸'})
    } else {
      await page.getByLabel('区域名称').fill('北岸')
      await click(85,-65)
    }
    const painted = await current()
    assert.equal(painted.topologyData.environment.areas[0].name,'北岸')
    assert.deepEqual(painted.ruleData,before.ruleData)
    await page.mouse.click(...await page.evaluate(()=>point(85,-65)),{button:'right'})
    await key('Backspace')
    await key('Delete')
    const cleared = await current()
    assert.equal(cleared.topologyData.environment?.areas.length ?? 0,0)
    assert.deepEqual(cleared.topologyData.segments,segments)
    assert.deepEqual(cleared.ruleData,before.ruleData)
    assert.equal(await page.locator('.delete-dialog[open]').count(),0)
    await key('Control+z')
    assert.deepEqual(await current(),painted)
    await key('Escape')
  }
  async function roundTrip() {
    await verify(false)
    const version = await save()
    await page.reload()
    await ready(4)
    assert.deepEqual(await current(),scene(version))
    await verify(true)
    assert.deepEqual(await current(),scene(version))
    return version
  }
  await page.evaluate(()=>editor.setActiveProfile('painted-2lane'))
  await key('d')
  await key('q')
  for (const [i,[x,y]] of [[0,100],[0,-100],[100,0],[-100,0]].entries()) {
    await click(0,0)
    await click(x,y)
    await ready(i+1)
  }
  const first = await roundTrip()
  await page.evaluate(()=>projectStore.loadFromTemplate('builtin:cross',2))
  await ready(4)
  const second = await roundTrip()
  await history('/'+first.id,first,second)
  assert.deepEqual(errors,[])
  console.log('D114 OK: identical four arms, signal and area delete/undo, hand-drawn and sample before and after reload')
})

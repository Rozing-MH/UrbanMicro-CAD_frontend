import assert from 'node:assert/strict'
import { scene } from './project-checks.mjs'
import { runRuleTest } from './rule-browser.mjs'

await runRuleTest('T02 车道和路口', async (page, {key,click,ready,save,current,history}, errors) => {
  const versions = []
  const input = () => page.evaluate(()=>rules.simulationInput(sim.odMatrix,sim.vehicleMix).rules.ruleSets)
  const hub = sets => sets.find(s=>s.nodeId==='n1')
  const byLane = sets => Object.fromEntries(sets.flatMap(s=>s.laneRestrictions.map(r=>[r.laneId,r.restriction])))
  const decals = () => page.evaluate(()=>world.children.filter(o=>o.name.startsWith('crosswalk:n1:'))
    .map(o=>[o.name, o.geometry.attributes.position.count]))
  for (const [name,count,mode] of [
    ['2+4潮汐断面',12,'ROUNDABOUT'],
    ['3+1公交专用断面',10,'YIELD'],
  ]) {
    await page.getByTitle('项目资源').click()
    await page.locator('.category-select').selectOption('CUSTOM')
    await page.locator('.asset-load-btn').filter({hasText:name}).click()
    await page.waitForFunction(n=>road.lanes.size===n && projectStore.isDirty,count)
    await key('v')
    await click(0,50)
    const rows = page.locator('.rule-row')
    await rows.first().waitFor()
    const defaults = byLane(await input())
    assert.equal(Object.keys(defaults).length,count)
    const all = ['CAR','BUS','TRUCK','BIKE','TRAM']
    const expected = Array.from({length:count/2},(_,i)=>count===12 || i<3 ? all : [i===3?'BUS':'BIKE'])
    for (const seg of ['s1','s2']) {
      expected.forEach((list,i)=>assert.deepEqual(defaults[seg+':lane:'+i].allowedVehicleTypes,list))
    }
    assert.deepEqual(await rows.evaluateAll(nodes=>nodes.map(row=>
      [...row.querySelectorAll('.vehicles input:checked')].map(x=>x.value))),expected)
    const row = rows.nth(count===12?2:3)
    const speed = row.getByLabel('限速 km/h')
    await speed.fill('30')
    await speed.blur()
    if (count===12) await row.locator('input[value=TRUCK]').uncheck()
    else assert.equal(await row.getByLabel('公交专用').isChecked(),true)
    await page.evaluate(()=>document.activeElement.blur())
    if(count===12) {
      // 2+4 潮汐断面的第三、四车道分界在 x=0.5。画笔只改这一道的标线。
      await key('r')
      await click(.5,50)
      await click(.5,70)
      await page.waitForFunction(()=>rules.laneRestrictions.get('s1:lane:2')?.markingRanges?.length===1)
      await key('v')
    } else {
      await row.locator('select').selectOption('SOLID_WHITE')
      await page.evaluate(()=>document.activeElement.blur())
    }
    await click(0,0)
    const control = page.getByLabel('控制方式')
    assert.equal(await control.inputValue(),'YIELD')
    assert.equal(hub(await input()).crosswalkEnabled,true)
    assert.deepEqual(await decals(),[])
    await page.getByRole('button',{name:'关闭横道'}).click()
    assert.equal(hub(await input()).crosswalkEnabled,false)
    await key('Control+z')
    assert.equal(hub(await input()).crosswalkEnabled,true)
    const north = page.getByLabel('北',{exact:true})
    await north.check()
    await north.uncheck()
    assert.equal(hub(await input()).crosswalkEnabled,false)
    await page.evaluate(()=>document.activeElement.blur())
    await key('Control+z')
    await key('Control+z')
    assert.equal(await page.getByRole('button',{name:'关闭横道'}).count(),1)
    assert.equal(hub(await input()).crosswalkEnabled,true)
    await key('Control+y')
    await control.selectOption('NONE')
    await control.selectOption(mode)
    await page.evaluate(()=>document.activeElement.blur())
    const final = await input()
    const set = hub(final)
    assert.equal(set.nodeControlMode,mode)
    assert.deepEqual(set.crosswalks.map(c=>c.position),['NORTH'])
    const laneId = count===12?'s1:lane:2':'s1:lane:3'
    const rule = {laneId,speedLimit:30,allowedVehicleTypes:count===12?all.filter(t=>t!=='TRUCK'):['BUS'],
      isBusOnly:count===10,markingType:'SOLID_WHITE',allowLeftChange:false,allowRightChange:false}
    if (count===12) {
      const [r]=byLane(final)[laneId].markingRanges
      const length=await page.evaluate(()=>road.getSegment('s1').length)
      assert.ok(Math.abs((r.end-r.start)*length-20)<.5)
      assert.equal(r.type,'SOLID_WHITE')
      Object.assign(rule,{markingType:'DASHED_WHITE',allowLeftChange:true,allowRightChange:true,markingRanges:[r]})
    }
    assert.deepEqual(byLane(final),{...defaults,[laneId]:rule})
    const expectedDecals = await decals()
    assert.equal(expectedDecals.length,1)
    assert.ok(expectedDecals[0][1]>=4)
    for (let i=0;i<3;i++) await key('Control+z')
    assert.equal(hub(await input()).nodeControlMode,'YIELD')
    assert.deepEqual(await decals(),[])
    for (let i=0;i<3;i++) await key('Control+y')
    assert.deepEqual(await input(),final)
    const saved = await save()
    versions.push(saved)
    assert.deepEqual(byLane(saved.ruleData.ruleSets),{[laneId]:rule})
    assert.equal(hub(saved.ruleData.ruleSets).nodeControlMode,mode)
    await page.reload()
    await ready(2)
    assert.deepEqual(await current(),scene(saved))
    assert.deepEqual(await input(),final)
    assert.deepEqual(await decals(),expectedDecals)
    assert.deepEqual(errors,[])
    console.log(name,count,'lanes',laneId,mode)
  }
  await history('/'+versions[0].id,...versions)
  console.log('T02 OK')
})

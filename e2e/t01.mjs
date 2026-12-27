import assert from 'node:assert/strict'
import { scene } from './project-checks.mjs'
import { runRuleTest } from './rule-browser.mjs'

await runRuleTest('T01 允许出口', async (page, {key,click,ready,save,current,history}, errors) => {
  const read = () => page.evaluate(() => {
    const j = rules.movements.junctions.get('n1')
    return {
      outgoing: [...j.outgoing.keys()].sort(),
      rows: Object.fromEntries([...j.incoming].map(([id,r])=>[id,[r.manual,r.directions,r.exits]])),
      allowed: rules.simulationInput(sim.odMatrix,sim.vehicleMix).rules.ruleSets
        .flatMap(set=>set.laneConnectors.map(c=>[c.fromLaneId,c.toLaneId])),
    }
  })
  const tap = async id => {
    const p = await page.evaluate(id => {
      const mesh = world.children.find(o=>o.userData.laneAnchor?.laneId===id)
      if (!mesh) throw Error('找不到锚点 ' + id)
      return point(mesh.position.x,mesh.position.z,mesh.position.y)
    },id)
    await page.mouse.click(...p)
  }
  const versions = []
  for (const [name, out, types] of [
    ['2+4潮汐断面',2,['CAR','CAR','CAR','CAR']],
    ['3+1公交专用断面',3,['BUS','BIKE']],
  ]) {
    await page.getByTitle('项目资源').click()
    await page.locator('.category-select').selectOption('CUSTOM')
    await page.locator('.asset-load-btn').filter({hasText:name}).click()
    await page.waitForFunction(n=>road.lanes.size===n && projectStore.isDirty,2*(out+types.length))
    await key('l')
    const expected = {outgoing:[], rows:{}, allowed:[]}
    for (const [a,b] of [['s1','s2'],['s2','s1']]) {
      assert.deepEqual(await page.evaluate(a=>road.getLanesBySegment(a).filter(l=>l.direction==='BACKWARD').map(l=>l.type),a),types)
      for (let i=0;i<out;i++) expected.outgoing.push(a+':lane:'+i)
      for (let i=0;i<types.length;i++) {
        const from = a+':lane:'+(out+i), to = b+':lane:'+(i%out)
        await tap(from)
        await tap(to)
        expected.rows[from] = [false,['STRAIGHT'],[to]]
        expected.allowed.push([from,to])
      }
    }
    assert.deepEqual(await read(),expected)
    const source = 's1:lane:'+out
    const turn = 's1:lane:0'
    await tap(source)
    await tap(turn)
    await key('a')
    await tap(source)
    const picker = page.locator('.arrow-picker')
    assert.deepEqual(await picker.locator('input').evaluateAll(items=>items.map(i=>i.checked)),[false,true,false,true])
    await picker.getByText('确定').click()
    assert.deepEqual((await read()).rows[source],[true,['STRAIGHT','U_TURN'],['s2:lane:0',turn]])
    await key('g')
    await click(0,0)
    const selects = page.locator('.tr-picker select')
    await selects.nth(0).selectOption('s1')
    await selects.nth(1).selectOption('s1')
    assert.equal(await selects.nth(2).inputValue(),'NO_UTURN')
    await page.locator('.tr-picker').getByText('确认').click()
    expected.rows[source] = [true,['STRAIGHT','U_TURN'],['s2:lane:0']]
    assert.deepEqual(await read(),expected)
    for (let i=0;i<3;i++) await key('Control+z')
    assert.deepEqual((await read()).rows[source],[false,['STRAIGHT'],['s2:lane:0']])
    for (let i=0;i<3;i++) await key('Control+y')
    assert.deepEqual(await read(),expected)
    // 重连已被禁转规则排除的连接也应只删除连线，禁转和手动箭头不变。
    await key('l')
    await tap(source)
    await tap(turn)
    await page.waitForFunction(n=>rules.laneConnectors.size===n,types.length*2)
    await key('Control+z')
    assert.equal(await page.evaluate(()=>rules.laneConnectors.size),types.length*2+1)
    await key('Control+y')
    assert.deepEqual(await read(),expected)
    const saved = await save()
    versions.push(saved)
    const set = saved.ruleData.ruleSets.find(s=>s.nodeId==='n1')
    assert.equal(set.laneConnectors.length,types.length*2)
    assert.equal(set.laneArrows.length,1)
    await page.reload()
    await ready(2)
    assert.deepEqual(await current(),scene(saved))
    assert.equal(await page.evaluate(()=>rules.laneConnectors.size),types.length*2)
    assert.deepEqual(await read(),expected)
    assert.deepEqual(errors,[])
    console.log(name,Object.keys(expected.rows).length,'approaches,',expected.allowed.length,'allowed')
  }
  await history('/'+versions[0].id,...versions)
  console.log('T01 OK')
})

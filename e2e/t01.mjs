import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runProjectTest } from './project-browser.mjs'
import { projectChecks, scene } from './project-checks.mjs'

const design = readFileSync(new URL('../../Backend/docs/开发设计文档/数据库设计文档.md',import.meta.url),'utf8')
const seed = design.match(/-- 6\. 初始化数据([\s\S]*?)-- 建库脚本结束/)?.[1]
assert.ok(seed && !/INSERT\s+INTO\s+sys_user/i.test(seed))

async function register(page,base,name) {
  await page.goto(base+'login')
  await page.locator('.tab').last().click()
  await page.locator('input[type=text]').fill(name)
  await page.locator('input[type=email]').fill(name+'@example.invalid')
  await page.locator('input[type=password]').fill(randomUUID())
  await page.locator('.submit-btn').click()
  await page.getByText('+ 新建项目').waitFor()
}

await runProjectTest(async (page, base, sql) => {
  sql(seed)
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  page.on('dialog', dialog => dialog.accept())
  const {key, click, ready, save, current, history} = projectChecks(page)
  page.setDefaultTimeout(9000)
  await register(page,base,'t01_demo')
  await page.getByText('+ 新建项目').click()
  await page.getByPlaceholder('例：东城区改造方案').fill('T01 允许出口')
  await page.getByRole('button', {name: '创建', exact: true}).click()
  await ready(0)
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
    const saved = await save()
    versions.push(saved)
    const set = saved.ruleData.ruleSets.find(s=>s.nodeId==='n1')
    assert.equal(set.laneConnectors.length,types.length*2+1)
    assert.equal(set.laneArrows.length,1)
    await page.reload()
    await ready(2)
    assert.deepEqual(await current(),scene(saved))
    assert.deepEqual(await read(),expected)
    assert.deepEqual(errors,[])
    console.log(name,Object.keys(expected.rows).length,'approaches,',expected.allowed.length,'allowed')
  }
  await history('/'+versions[0].id,...versions)
  console.log('T01 OK')
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { withCluster } from '../../Backend/scripts/p01.mjs'
import { init } from '../../Backend/scripts/schema.mjs'
import { projectBrowser } from './project-browser.mjs'
import { projectChecks, scene } from './project-checks.mjs'

const ids = [
  'ramp-wide', 'ramp-fast', 'ramp-3lane', 'ramp-paired',
  'collector-3', 'collector-6', 'express-4', 'express-6',
  'express-8', 'express-10', 'auxiliary-3-2', 'auxiliary-2-3',
]
const name = 'P04 立交断面'
const password = randomUUID()

await withCluster(async ({sql,serve}) => {
  sql(init,'postgres',true)
  console.log('PostgreSQL | PostGIS', sql("SELECT current_setting('server_version'), postgis_lib_version()"))
  const profiles = () => JSON.parse(sql(`SELECT jsonb_object_agg(snapshot_data#>>'{profile,id}',snapshot_data->'profile')
    FROM prj_template WHERE category='ROAD_SECTION' AND user_id IS NULL`))
  const original = profiles()
  const errors = []
  const session = (register, exercise) => serve('postgres', projectBrowser(async (page,base) => {
    page.on('pageerror',err=>errors.push(err.message))
    page.setDefaultTimeout(12000)
    await page.goto(base+'login')
    if (register) await page.locator('.tab').last().click()
    await page.locator('input[type=text]').fill('p04_owner')
    await page.locator('input[type=password]').fill(password)
    await page.locator('.submit-btn').click()
    await page.getByText('+ 新建项目').waitFor()
    await exercise(page,projectChecks(page))
    assert.deepEqual(errors,[])
  }), {prod:false})

  let first
  await session(true,async (page,{key,click,ready,save}) => {
    await page.getByText('+ 新建项目').click()
    await page.getByPlaceholder('例：东城区改造方案').fill(name)
    await page.getByRole('button',{name:'创建',exact:true}).click()
    await ready(0)
    // Separate rows keep the widest roads clear of one another.
    for (const [i,id] of ids.entries()) {
      const x = (i%4)*80-120, y = Math.floor(i/4)*70-70
      await page.getByText(original[id].name,{exact:true}).click()
      await key('d')
      await click(x-25,y)
      await click(x+25,y)
      await ready(i+1)
      await key('v')
    }
    first = await save()
    assert.deepEqual(first.topologyData.segments.map(s=>s.profile),ids.map(id=>original[id]))
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Network.clearBrowserCache')
  })

  // Only the disposable database survives. Keep the profile ID and change its actual lane width.
  sql(`UPDATE prj_template SET snapshot_data=jsonb_set(jsonb_set(snapshot_data,
    '{profile,lanes,0,width}','4.75'),'{profile,totalWidth}','4.75')
    WHERE category='ROAD_SECTION' AND user_id IS NULL AND snapshot_data#>>'{profile,id}'='ramp-wide'`)
  const updated = profiles()['ramp-wide']
  assert.equal(original['ramp-wide'].totalWidth,4.5)
  assert.equal(updated.totalWidth,4.75)
  await session(false,async (page,{key,click,ready,current,save,history}) => {
    await page.locator('.project-card').filter({hasText:name}).click()
    await ready(ids.length)
    assert.deepEqual(await current(),scene(first))
    await page.getByText(updated.name,{exact:true}).click()
    await key('u')
    await click(-40,0)
    await page.waitForFunction(()=>[...road.segments.values()].some(s=>s.profile.totalWidth===4.75))
    const second = await save()
    const expected = ids.map(id=>id==='collector-6' ? updated : original[id])
    assert.deepEqual(second.topologyData.segments.map(s=>s.profile),expected)
    await page.reload()
    await ready(ids.length)
    assert.deepEqual(await current(),scene(second))
    await history('/'+first.id,first,second)
    await page.getByTitle('项目资源').click()
    await page.getByLabel('样例分类').selectOption('BRIDGE_INTERCHANGE')
    for (const [bridge,n] of [['南昌八一大桥',69],['赣州新世纪大桥',39]]) {
      const preview = page.locator('.asset-load-btn').filter({hasText:bridge}).locator('.bridge-preview')
      await preview.waitFor()
      assert.equal(await preview.locator('polyline').count(),n,bridge)
    }
    assert.deepEqual(await current(),scene(second))
    console.log('P04 OK: 12 drawn profiles, clean browser and restarted service, both widths and both versions')
  })
})

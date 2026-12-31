import assert from 'node:assert/strict'
import { legacyCentury, upgradeCentury } from '../../Backend/scripts/catalog.mjs'
import { scene } from './project-checks.mjs'
import { runRuleTest } from './rule-browser.mjs'

await runRuleTest('U71 新世纪大桥立交',async(page,{ready,save,current,history},errors,sql)=>{
  sql(`UPDATE prj_template SET snapshot_data='${JSON.stringify(legacyCentury)}'::jsonb
    WHERE snapshot_data->>'key'='builtin:century' AND user_id IS NULL`)
  const load=()=>page.evaluate(()=>projectStore.loadFromTemplate('builtin:century'))
  const loop=()=>page.evaluate(async()=>{
    const {junctionLayout,clippedSections}=await import('/src/services/junctionGeometry.ts')
    const ramp=road.segments.get('south-loop-west')
    const cuts=new Map([ramp.startNodeId,ramp.endNodeId].map(id=>[id,junctionLayout(road.nodes.get(id),road.segments)]))
    const path=clippedSections(ramp,cuts)
    const middle=ramp.centerLine.slice(25,-25)
    return Math.max(...middle.map(p=>Math.min(...path.map(q=>Math.hypot(p.x-q.x,p.y-q.y)))))
  })
  assert.equal(await load(),true)
  await ready(26)
  assert.ok(await loop()<.01)
  const first=await save()
  sql(upgradeCentury)
  await page.reload()
  await ready(26)
  assert.deepEqual(await current(),scene(first))
  assert.ok(await loop()<.01)
  await page.getByTitle('项目资源').click()
  await page.getByLabel('样例分类').selectOption('BRIDGE_INTERCHANGE')
  await page.locator('.asset-load-btn').filter({hasText:'赣州新世纪大桥'}).click()
  await ready(39)
  assert.ok(await loop()<.01)
  const second=await save()
  await page.reload()
  await ready(39)
  assert.deepEqual(await current(),scene(second))
  await history('/'+first.id,first,second)
  assert.deepEqual(errors,[])
  console.log('U71 old and new loop paving, catalog upgrade and both saved versions verified')
})

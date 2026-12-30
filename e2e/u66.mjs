import assert from 'node:assert/strict'
import { scene } from './project-checks.mjs'
import { runRuleTest } from './rule-browser.mjs'

await runRuleTest('U66 八一立交地面路网',async(page,{key,ready,save,current},errors)=>{
  await key('v')
  await page.getByTitle('项目资源').click()
  await page.getByLabel('样例分类').selectOption('BRIDGE_INTERCHANGE')
  await page.locator('.asset-load-btn').filter({hasText:'南昌八一大桥'}).click()
  await ready(69)
  const saved=await save()
  const lanes=new Map(saved.topologyData.segments.map(s=>[s.id,s.profile.lanes.length]))
  assert.deepEqual(['yangming','collector','collector-east','bridge-merge','to-yangming'].map(id=>lanes.get(id)),[4,4,2,1,1])
  for(const id of ['to-bridge','bridge-entry','from-yangming','yangming-loop','loop-entry'])assert.equal(lanes.get(id),1,id)
  await page.reload()
  await ready(69)
  assert.deepEqual(await current(),scene(saved))
  assert.deepEqual(errors,[])
  console.log('Bayi topology, single-lane ramps, rules and demand survived reload')
})

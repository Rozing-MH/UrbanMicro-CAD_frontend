import assert from 'node:assert/strict'
import { scene } from './project-checks.mjs'
import { runRuleTest } from './rule-browser.mjs'

await runRuleTest('U66 八一立交地面路网',async(page,{key,ready,save,current},errors,sql)=>{
  const sections = await page.evaluate(async()=>{
    const {default:api} = await import('/src/api/client.ts')
    const rows = (await api.get('/templates?category=ROAD_SECTION')).data.data
    const bridge = rows.find(t=>t.profile.id==='bridge-4')
    const detail = (await api.get('/templates/'+bridge.id)).data.data
    const legacy = (await api.get('/templates/cross-sections/bridge-4')).data.data
    return {rows,detail,legacy}
  })
  assert.equal(sections.rows.length,27)
  const catalog = new Map(sections.rows.map(t=>[t.profile.id,t.profile]))
  assert.deepEqual(sections.detail.profile,catalog.get('bridge-4'))
  assert.deepEqual(sections.legacy,catalog.get('bridge-4'))
  const added = ['bridge-4','bayi-collector','bayi-collector-loop','street-2lane','street-2lane-bike',
    'street-1lane','street-1lane-bike','bayi-bike']
  for (const id of added) {
    await page.getByText(catalog.get(id).name,{exact:true}).click()
    assert.equal(await page.evaluate(()=>editor.activeProfileId),id)
  }
  await key('v')
  await page.getByTitle('项目资源').click()
  await page.getByLabel('样例分类').selectOption('BRIDGE_INTERCHANGE')
  await page.locator('.asset-load-btn').filter({hasText:'南昌八一大桥'}).click()
  await ready(69)
  const saved=await save()
  const used=saved.topologyData.segments.map(s=>s.profile)
  assert.equal(new Set(used.map(p=>p.id)).size,11)
  assert.deepEqual(added.map(id=>used.filter(p=>p.id===id).length),[5,3,3,12,1,6,1,9])
  for (const profile of used) assert.deepEqual(profile,catalog.get(profile.id))
  const lanes=new Map(saved.topologyData.segments.map(s=>[s.id,s.profile.lanes.length]))
  assert.deepEqual(['yangming','collector','collector-east','bridge-merge','to-yangming'].map(id=>lanes.get(id)),[4,4,2,1,1])
  for(const id of ['to-bridge','bridge-entry','from-yangming','yangming-loop','loop-entry'])assert.equal(lanes.get(id),1,id)
  // 修改系统库后，重开快照保持原值。缺少任一必需断面时不得替换工程。
  sql(`UPDATE prj_template SET snapshot_data=jsonb_set(jsonb_set(snapshot_data,
    '{profile,sidewalk,leftWidth}','1.25'),'{profile,totalWidth}','18.25')
    WHERE category='ROAD_SECTION' AND snapshot_data->'profile'->>'id'='bridge-4'`)
  await page.reload()
  await ready(69)
  assert.deepEqual(await current(),scene(saved))
  const load = ()=>page.evaluate(()=>projectStore.loadFromTemplate('builtin:bayi'))
  const bike = " WHERE category='ROAD_SECTION' AND snapshot_data->'profile'->>'id'='bayi-bike'"
  sql('UPDATE prj_template SET is_deleted=true'+bike)
  await assert.rejects(load(),/bayi-bike/)
  assert.deepEqual(await current(),scene(saved))
  sql('UPDATE prj_template SET is_deleted=false'+bike)
  assert.equal(await load(),true)
  const reloaded=await current()
  assert.equal(reloaded.topologyData.segments.find(s=>s.id==='bayi').profile.totalWidth,18.25)
  assert.deepEqual(errors,[])
  console.log('Bayi topology, single-lane ramps, rules and demand survived reload')
})

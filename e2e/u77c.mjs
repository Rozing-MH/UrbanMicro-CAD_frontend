import assert from 'node:assert/strict'
import { upgradeCatalog } from '../../Backend/scripts/catalog.mjs'
import { scene } from './project-checks.mjs'
import { runRuleTest } from './rule-browser.mjs'

await runRuleTest('U77-C 旧桥与新岸线',async(page,{ready,save,current,history,api,key,click},errors,sql)=>{
  page.on('console',msg=>{ if (/Shader Error|VALIDATE_STATUS/.test(msg.text())) errors.push(msg.text()) })
  const where = " WHERE snapshot_data->>'key'='builtin:bayi' AND user_id IS NULL"
  const load = key=>page.evaluate(key=>projectStore.loadFromTemplate('builtin:'+key),key)
  const water = async n=>page.waitForFunction(n=>
    world.getObjectByName('ground').material.uniforms.riverCount.value===n,n)
  await page.getByText('默认双车道').click()
  await key('d')
  await click(-165,0)
  await click(165,0)
  await ready(1)
  await key('Escape')
  const drawn = await current()
  assert.deepEqual(drawn.topologyData.sceneSettings,{})
  await water(0)
  sql("UPDATE prj_template SET snapshot_data=snapshot_data-'sceneSettings'"+where)
  assert.equal(await load('bayi'),true)
  const old = await current()
  const settings = old.topologyData.sceneSettings
  const rows = settings.river.sections
  await water(rows.length)
  // 手绘段沿用原端点，给它同名 ID 和同一断面。省略配置与显式关闭都不能召回江面。
  const manual = drawn.topologyData
  const segment = manual.segments[0]
  segment.id = 'bayi'
  segment.profile = old.topologyData.segments.find(s=>s.id==='bayi').profile
  for (const node of manual.nodes) node.connectedSegmentIds=['bayi']
  delete manual.lanes
  delete manual.halfEdges
  delete manual.sceneSettings
  const apply = file=>page.evaluate(file=>projectStore.importFromJson(JSON.stringify(file)),file)
  await apply(drawn)
  await ready(1)
  await water(0)
  manual.sceneSettings=settings
  await apply(drawn)
  await water(rows.length)
  await apply({...old,topologyData:{...old.topologyData,sceneSettings:{}}})
  await water(0)
  await ready(69)
  delete old.topologyData.sceneSettings
  const {id,version} = await page.evaluate(()=>projectStore.currentProject)
  const path = '/'+id
  const first = await api(path+'/snapshot','PUT',{...old,baseVersion:version})
  const custom = await page.evaluate(async profile=>{
    const {templateApi}=await import('/src/api/templateApi.ts')
    return templateApi.saveCrossSection({name:'八一个人断面',category:'CUSTOM',profile})
  },old.topologyData.segments[0].profile)
  const protectedRows = ()=>sql(`SELECT to_jsonb(p) FROM prj_project p;
    SELECT to_jsonb(s) FROM prj_snapshot s;
    SELECT to_jsonb(t) FROM prj_template t WHERE id='${custom.id}'`)
  const before = protectedRows()
  sql(upgradeCatalog)
  sql(upgradeCatalog)
  assert.equal(protectedRows(),before)
  await page.reload()
  await ready(69)
  await water(rows.length)
  assert.deepEqual((await current()).topologyData.sceneSettings,settings)
  assert.deepEqual(scene(await api(path)),old)
  // 将目录内路段和相应车道引用一起换名，几何与断面不变。
  sql(`UPDATE prj_template SET snapshot_data=replace(replace(snapshot_data::text,
    '"bayi"', '"new-span"'), 'bayi:lane:', 'new-span:lane:')::jsonb`+where)
  assert.equal(await load('bayi'),true)
  await page.waitForFunction(()=>road.segments.has('new-span') && world.getObjectByName('bridge-shadows'))
  await water(rows.length)
  assert.deepEqual((await current()).topologyData.sceneSettings,settings)
  await page.evaluate(async()=>{
    const {DeleteSegmentCommand}=await import('/src/commands/deleteRoadCommand.ts')
    const {historyStack}=await import('/src/commands/HistoryStack.ts')
    for (const id of ['new-span','yanjiang']) historyStack.execute(new DeleteSegmentCommand(id),editor.historySessionId)
  })
  await ready(67)
  await water(rows.length)
  for (const [shortcut,count] of [['Control+z',68],['Control+z',69],['Control+y',68],['Control+y',67]]) {
    await key(shortcut)
    await ready(count)
    await water(rows.length)
  }
  const second = await save()
  assert.deepEqual(second.topologyData.sceneSettings,settings)
  const copy = await api(path+'/save-as','POST',{name:'独立岸线',snapshot:scene(second)})
  assert.deepEqual(scene(await api('/'+copy.id)),scene(second))
  const bad = structuredClone(scene(second))
  bad.topologyData.sceneSettings.river.sections = 'SYSTEM_CONFIG'
  await api(path+'/snapshot','PUT',{...bad,baseVersion:second.version},400)
  assert.deepEqual(await api(path),second)
  sql(`UPDATE prj_template SET snapshot_data=jsonb_set(snapshot_data,'{riverSections,0,1}','17')
    WHERE category='SYSTEM_CONFIG' AND user_id IS NULL`)
  const devtools = await page.context().newCDPSession(page)
  await devtools.send('Network.clearBrowserCache')
  await page.reload()
  await ready(67)
  await water(rows.length)
  assert.deepEqual(await current(),scene(second))
  assert.deepEqual(scene(await api('/'+copy.id)),scene(second))
  await history(path,first,second)
  await page.evaluate(version=>projectStore.loadSnapshot(projectStore.currentProject.id,version),first.version)
  await ready(69)
  assert.equal((await current()).topologyData.sceneSettings.river.sections[0][1],17)
  assert.deepEqual(scene(await api(path+'/snapshots/'+first.version)),old)
  assert.equal(await load('century'),true)
  await ready(39)
  await water(0)
  assert.deepEqual((await current()).topologyData.sceneSettings,{framing:settings.framing})
  assert.equal(await load('bayi'),true)
  await ready(69)
  await water(rows.length)
  assert.equal((await current()).topologyData.sceneSettings.river.sections[0][1],17)
  assert.deepEqual(errors,[])
  console.log('U77-C legacy read, upgrade twice, personal section, renamed span, deletion, undo/redo and independent history OK')
})

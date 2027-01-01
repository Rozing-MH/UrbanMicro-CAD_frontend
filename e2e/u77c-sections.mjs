import assert from 'node:assert/strict'
import { upgradeCatalog } from '../../Backend/scripts/catalog.mjs'
import { scene } from './project-checks.mjs'
import { runRuleTest } from './rule-browser.mjs'

await runRuleTest('U77-C 断面副本与旧高架',async(page,{ready,save,current,history,api,key,click},errors,sql)=>{
  const load = key=>page.evaluate(key=>projectStore.loadFromTemplate('builtin:'+key, key==='viaduct'?4:2),key)
  const apply = data=>page.evaluate(data=>projectStore.importFromJson(JSON.stringify(data)),data)
  const render = async()=>{
    await page.waitForFunction(()=>world.getObjectByName('section:viaduct')?.getObjectByName('pier-cap'))
    return page.evaluate(()=>{
      const hub=world.children.find(o=>o.userData.nodeId==='n1' && o.userData.isIntersection)
      const deck=world.getObjectByName('section:viaduct')
      return {
        white:Array.from(hub.getObjectByName('lane-divider').geometry.attributes.position.array),
        caps:deck.children.filter(o=>o.name==='pier-cap').map(o=>o.position.toArray()),
        signs:['high_e','high_w'].map(id=>!!world.getObjectByName('section:'+id).getObjectByName('viaduct-exit')),
      }
    })
  }
  assert.equal(await load('viaduct'),true)
  await ready(15)
  const original=await current(), expected=await render()
  assert.ok(expected.white.length && expected.caps.length && expected.signs.every(Boolean))
  const copies=await page.evaluate(async()=>{
    const {useCrossSectionEditorStore}=await import('/src/stores/crossSectionEditorStore.ts')
    const {templateApi}=await import('/src/api/templateApi.ts')
    const store=useCrossSectionEditorStore()
    for (const id of ['viaduct','under_e','ramp_e_down']) {
      store.startEditing(road.getSegment(id).profile,id)
      await store.saveAsTemplate('copy-'+id)
      store.reset()
    }
    return (await templateApi.listCustomSections()).sort((a,b)=>a.name.localeCompare(b.name))
  })
  const copy=id=>copies.find(p=>p.name==='copy-'+id)
  assert.equal(copy('viaduct').furniture,'VIADUCT')
  assert.deepEqual(copy('under_e').junctionGuides,{atStart:true,dividers:[0,2]})
  assert.equal(copy('ramp_e_down').ramp,true)

  const legacy=structuredClone(original)
  for (const s of legacy.topologyData.segments) {
    if (s.furniture) {
      delete s.furniture
      s.profile.id='viaduct-deck-4'
    }
    delete s.profile.junctionGuides
    delete s.profile.ramp
  }
  const {id,version}=await page.evaluate(()=>projectStore.currentProject)
  const path='/'+id
  const first=await api(path+'/snapshot','PUT',{...legacy,baseVersion:version})
  const protectedRows=()=>sql(`SELECT to_jsonb(p) FROM prj_project p;
    SELECT to_jsonb(s) FROM prj_snapshot s;
    SELECT to_jsonb(t) FROM prj_template t WHERE user_id IS NOT NULL ORDER BY id`)
  sql(`UPDATE prj_template SET snapshot_data=snapshot_data #- '{profile,ramp}' #- '{profile,junctionGuides}'
    WHERE user_id IS NULL AND snapshot_data->'profile'->>'id' IN ('ramp-1lane','ramp-2lane','viaduct-approach')`)
  const before=protectedRows()
  sql(upgradeCatalog)
  sql(upgradeCatalog)
  assert.equal(protectedRows(),before)
  await page.reload()
  await ready(15)
  assert.deepEqual(await render(),expected)
  assert.deepEqual(scene(await api(path)),legacy)
  const data=await current()
  assert.deepEqual(data.ruleData,original.ruleData)
  for (const s of data.topologyData.segments) {
    if (s.profile.furniture) s.profile=copy('viaduct')
    if (s.profile.junctionGuides) s.profile=copy('under_e')
    if (s.profile.ramp) s.profile=copy('ramp_e_down')
  }
  await apply(data)
  assert.deepEqual(await render(),expected)
  const second=await save()
  assert.deepEqual(scene(second),data)
  const invalid=structuredClone(data)
  invalid.topologyData.segments.find(s=>s.profile.junctionGuides).profile.junctionGuides.dividers=[0,4]
  await assert.rejects(apply(invalid),/导向线/)
  await api(path+'/snapshot','PUT',{...invalid,baseVersion:second.version},400)
  assert.deepEqual(await api(path),second)
  sql(`UPDATE prj_template SET snapshot_data=jsonb_set(snapshot_data,'{profile,junctionGuides,dividers}','[]')
    WHERE user_id IS NULL AND snapshot_data->'profile'->>'id'='viaduct-approach'`)
  await page.reload()
  await ready(15)
  assert.deepEqual(await current(),data)
  assert.deepEqual(await render(),expected)
  await history(path,first,second)
  assert.equal(await load('viaduct'),true)
  assert.ok((await render()).white.length<expected.white.length)

  // 从空白工程手绘同形路口，比较个人进口与相同配置的另一份断面。
  assert.equal(await load('empty'),true)
  await ready(0)
  await key('d')
  await key('q')
  for (const [i,[x,y]] of [[-135,0],[135,0],[0,-95],[0,95]].entries()) {
    await page.evaluate(id=>editor.setActiveProfile(id),i<2?copy('under_e').id:'main-4lane')
    await click(0,0)
    await click(x,y)
    await ready(i+1)
  }
  await key('v')
  const drawn=await current()
  const lines=()=>page.evaluate(()=>Array.from(world.children.find(o=>o.userData.isIntersection &&
    o.getObjectByName('lane-divider')).getObjectByName('lane-divider').geometry.attributes.position.array))
  const points=await lines()
  assert.ok(points.length)
  const approaches=drawn.topologyData.segments.filter(s=>s.profile.junctionGuides)
  assert.equal(approaches.length,2)
  for (const s of approaches) s.profile=original.topologyData.segments.find(s=>s.id==='under_e').profile
  await apply(drawn)
  assert.deepEqual(await lines(),points)
  assert.deepEqual(errors,[])
  console.log('D112 hand-drawn and catalog guides, caps, signs, personal copies, legacy history and reopen OK')
})

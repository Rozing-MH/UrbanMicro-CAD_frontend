import assert from 'node:assert/strict'
import { runRuleTest } from './rule-browser.mjs'
import { scene } from './project-checks.mjs'

await runRuleTest('U77-C 目录选项与复用',async(page,{ready,current,key,click,save,history},errors,sql)=>{
  const bridge = " WHERE snapshot_data->>'key'='builtin:bayi' AND user_id IS NULL"
  const id = sql('SELECT id FROM prj_template'+bridge)
  const config = " WHERE category='SYSTEM_CONFIG' AND user_id IS NULL"
  const card = page.locator('.asset-load-btn').filter({hasText:'南昌八一大桥'})
  const load = ()=>page.evaluate(()=>projectStore.loadFromTemplate('builtin:bayi'))
  await page.getByTitle('项目资源').click()
  await card.locator('.bridge-preview').waitFor()
  sql(`UPDATE prj_template SET snapshot_data=jsonb_set(snapshot_data,'{counts}','[2]')
    WHERE snapshot_data ? 'variants' AND user_id IS NULL;
    UPDATE prj_template SET snapshot_data=jsonb_set(snapshot_data,'{counts}','[4,6]')
    WHERE snapshot_data->>'key'='builtin:cross';
    UPDATE prj_template SET snapshot_data=jsonb_set(snapshot_data,'{counts}','[4]')${bridge};
    UPDATE prj_template SET snapshot_data=jsonb_set(snapshot_data,'{defaultProfileId}','"bridge-4"')${config};`)
  await page.reload()
  await ready(0)
  assert.deepEqual(await page.evaluate(()=>[editor.activeProfileId,road.drawingContext.activeCrossSectionId]),['bridge-4','bridge-4'])
  await key('d')
  await click(-165,0)
  await click(165,0)
  await ready(1)
  await key('Escape')
  const first=await save()
  assert.equal(first.topologyData.segments[0].profile.id,'bridge-4')
  await page.getByTitle('项目资源').click()
  await card.waitFor()
  assert.deepEqual(await page.getByLabel('样例主线车道数').locator('option').allTextContents(),['4 车道','6 车道'])
  assert.equal(await card.isDisabled(),true)
  assert.match(await card.innerText(),/缺少可用/)
  await assert.rejects(load(),/主线/)
  assert.deepEqual(await current(),scene(first))

  sql(`UPDATE prj_template SET snapshot_data=snapshot_data || '{"counts":[2],"detail":"实库摘要"}'::jsonb${bridge}`)
  const requests=[]
  page.on('request',r=>{
    if (r.url().includes('/api/templates')) requests.push(r.url().split('/api/templates')[1])
  })
  const reads=()=>['/'+id,'?category=ROAD_SECTION',''].map(path=>requests.filter(r=>r===path).length)
  await page.getByRole('button',{name:'刷新目录'}).click()
  assert.deepEqual(await current(),scene(first))
  await card.locator('.bridge-preview').waitFor()
  assert.match(await card.innerText(),/实库摘要/)
  assert.deepEqual(reads(),[1,1,1])
  await card.click()
  await ready(69)
  assert.equal(await load(),true)
  assert.deepEqual(reads(),[1,1,1])
  const second=await save()
  await history('/'+first.id,first,second)
  sql(`UPDATE prj_template SET snapshot_data=jsonb_set(snapshot_data,'{detail}','"更新摘要"')${bridge}`)
  assert.equal(await load(),true)
  await card.getByText('更新摘要').waitFor()
  assert.deepEqual(reads(),[2,2,2])
  const renewed=page.waitForResponse(r=>r.url().endsWith('/templates/'+id))
  await page.evaluate(async()=>{
    const {getToken,acceptSession}=await import('/src/api/client.ts')
    acceptSession(getToken(),getToken())
  })
  await renewed
  await card.locator('.bridge-preview').waitFor()
  assert.equal(await load(),true)
  assert.deepEqual(reads(),[3,3,3])
  sql("UPDATE prj_template SET snapshot_data=snapshot_data-'defaultProfileId'"+config)
  await page.reload()
  await ready(69)
  assert.equal(await page.evaluate(()=>editor.activeProfileId),'default-2lane')
  assert.deepEqual(await current(),scene(second))
  await history('/'+first.id,first,second)
  assert.deepEqual(errors,[])
  console.log('D113 OK: dynamic counts, hand drawing, missing variant, one read per version/session, history')
})

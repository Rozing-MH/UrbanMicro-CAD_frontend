import assert from 'node:assert/strict'
import { scene } from './project-checks.mjs'
import { runRuleTest } from './rule-browser.mjs'
import { paintTurn } from './u37-checks.mjs'

await runRuleTest('U37 路口标线',async(page,checks,errors)=>{
  const {key,click,ready,save,current,history}=checks
  const {inspect,hidden,painted}=await paintTurn(page,checks,ready)
  const first=await save()
  await page.reload()
  await ready(4)
  assert.deepEqual(await current(),scene(first))
  assert.deepEqual(await inspect(),hidden)
  await key('v')
  await click(0,0)
  await page.getByLabel('显示直行辅助线').check()
  assert.deepEqual(await inspect(),painted)
  const second=await save()
  await history('/'+first.id,first,second)
  await page.reload()
  await ready(4)
  assert.deepEqual(await current(),scene(second))
  assert.deepEqual(await inspect(),painted)
  assert.deepEqual(errors,[])
  console.log('U37 saved and reopened two versions with independent straight guides')
})

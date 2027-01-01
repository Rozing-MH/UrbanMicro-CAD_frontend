import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runRuleTest } from './rule-browser.mjs'

// D119: use an actual crowded window, then reset and archive a smaller one.
await runRuleTest('P04-D 八一大流量', async (page,{ready,save,api},errors,sql)=>{
  const panel = page.getByRole('dialog',{name:'评估导出与归档'})
  const button = (name,scope=panel)=>scope.getByRole('button',{name,exact:true})
  const count = ()=>Number(sql('SELECT count(*) FROM rpt_evaluation_report'))
  const requests = []
  page.on('request',req=>{
    if (req.url().endsWith('/reports/export')) requests.push(req)
  })
  const download = async (name,scope)=>{
    const [item] = await Promise.all([page.waitForEvent('download'),button(name,scope).click()])
    return readFile(await item.path())
  }
  async function openWindow(end) {
    await page.evaluate(()=>{window.nowMs=0; performance.now=()=>window.nowMs})
    await page.getByTitle('开始仿真',{exact:true}).click()
    await page.waitForFunction(()=>sim.state==='RUNNING')
    await page.evaluate(time=>{window.nowMs=(time+1)*1000},end)
    await page.waitForFunction(time=>sim.currentTime===time+1,end,{timeout:60000})
    await page.getByTitle('导出与归档').click()
    await panel.waitFor()
    await panel.getByRole('status').waitFor({state:'hidden'})
    await page.waitForFunction(()=>sim.state==='PAUSED')
  }
  await page.evaluate(async()=>{
    await projectStore.loadFromTemplate('builtin:bayi')
    sim.setODMatrix({pairs:sim.odMatrix.pairs.map(p=>({...p,volumePerHour:p.volumePerHour*3}))})
  })
  await ready(69)
  const saved = await save()
  const project = '/'+saved.id
  const history = await api(project+'/snapshots')
  const exportPdf = '导出 PDF 并归档'
  await openWindow(180)
  const samples = await page.evaluate(async()=>{
    const rows = await sim.trajectory(180)
    return {count:rows.length,bytes:new Blob([JSON.stringify(rows)]).size}
  })
  assert.ok(samples.bytes>2_100_000)
  const track = await download('车辆轨迹 CSV')
  const metrics = await download('评估指标 CSV')
  assert.equal(track.toString().trim().split('\n').length-1,samples.count)
  await button(exportPdf).click()
  const alert = panel.getByRole('alert')
  await alert.waitFor()
  assert.equal(requests.length,0)
  assert.match(await alert.innerText(),/未归档.*CSV/)
  assert.equal(await button('重试').count(),0)
  assert.deepEqual(await page.evaluate(()=>[sim.state,sim.stats.windowEnd]),['PAUSED',180])
  assert.deepEqual(await download('车辆轨迹 CSV'),track)
  assert.deepEqual(await download('评估指标 CSV'),metrics)
  assert.equal(count(),0)
  await button('关闭').click()
  await page.getByTitle('重置仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='IDLE')

  await openWindow(60)
  const smaller = await download('车辆轨迹 CSV')
  const smallerMetrics = await download('评估指标 CSV')
  const pdf = await download(exportPdf)
  assert.equal(pdf.subarray(0,5).toString(),'%PDF-')
  assert.equal(requests.length,1)
  assert.equal(count(),1)
  const archived = requests[0].postDataJSON()
  assert.equal(archived.heatmapConfig.windowEnd,60)
  assert.deepEqual(archived.flightLineData.options,saved.ruleData.simulation)
  assert.equal(archived.flightLineData.samples.length,smaller.toString().trim().split('\n').length-1)
  await page.reload()
  await ready(69)
  await page.getByTitle('导出与归档').click()
  const entry = panel.locator('.entry')
  await entry.waitFor()
  assert.match(await entry.innerText(),/v2 · 55–60 秒/)
  assert.deepEqual(await download('轨迹 CSV',entry),smaller)
  assert.deepEqual(await download('指标 CSV',entry),smallerMetrics)
  assert.equal((await download('下载 PDF',entry)).subarray(0,5).toString(),'%PDF-')
  assert.deepEqual(await api(project+'/snapshots'),history)
  assert.deepEqual(await api(project),saved)
  assert.deepEqual(errors,[])
  console.log('P04-D local only',samples,'archived samples',archived.flightLineData.samples.length,
    'request bytes',requests[0].postDataBuffer().length)
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runRuleTest } from './rule-browser.mjs'

const dir = fileURLToPath(new URL('./.cache/e03/',import.meta.url))
mkdirSync(dir,{recursive:true})
await runRuleTest('E03 转弯报告', async (page,{key,click,ready,save},errors,sql) => {
  const button = name => page.getByRole('button',{name,exact:true})
  const download = async (name,file) => {
    const [item] = await Promise.all([page.waitForEvent('download'),button(name).click()])
    await item.saveAs(dir+file)
    return readFileSync(dir+file)
  }
  const panel = page.getByRole('dialog',{name:'评估导出与归档'})
  const open = async () => {
    await page.getByTitle('导出与归档').click()
    await panel.waitFor()
    await panel.getByRole('status').waitFor({state:'hidden'})
  }
  await page.getByText('默认双车道').click()
  await key('d')
  await click(-30,0)
  await click(0,0)
  await ready(1)
  await click(0,-40)
  await ready(2)
  await key('t')
  await click(0,0)
  await page.getByLabel('信控策略').waitFor()
  await page.evaluate(() => {
    const [a,b] = road.segments.values()
    const [from,,to] = road.lanes.keys()
    rules.addLaneConnector({id:'turn',fromLaneId:from,toLaneId:to,fromAnchor:{x:-20,y:0},toAnchor:{x:0,y:-20}})
    const [light] = rules.trafficLights.values()
    rules.updateTrafficLight(light.id,{steps:[{...light.steps[0],greenLanes:[from],minGreenTime:30,
      maxGreenTime:30,yellowTime:2,allRedTime:1}]})
    sim.setODMatrix({pairs:[{fromNodeId:a.startNodeId,toNodeId:b.endNodeId,volumePerHour:36}]})
    sim.setVehicleMix({ratios:[{type:'CAR',ratio:1}]})
  })
  await page.evaluate(()=>{
    sim.setMOBILParams({politenessFactor:0.37})
    sim.setSimulatedDuration(2700)
  })
  const saved = await save()
  assert.equal(saved.ruleData.simulation.mobil.politenessFactor,0.37)
  await key('v')
  await page.evaluate(()=>{ performance.now = () => window.nowMs; window.nowMs = 0 })
  await page.getByTitle('开始仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='RUNNING')
  await page.getByTitle('流量热力图',{exact:true}).click()
  await page.evaluate(()=>{window.nowMs=6000})
  await page.waitForFunction(()=>sim.currentTime===6)
  await open()
  assert.equal(await page.evaluate(()=>sim.state),'PAUSED')
  assert.equal(await page.locator('.stat.los .stat-value').innerText(),'A')
  const trajectory = await download('车辆轨迹 CSV','track.csv')
  assert.equal(trajectory.subarray(0,3).toString('hex'),'efbbbf')
  const track = trajectory.toString().trim().split('\r\n').slice(1).map(line=>line.split(','))
  assert.ok(track.length && track.every(([id,v,start,end,t])=>id===saved.id && +v===saved.version &&
    start==='0' && end==='5' && +t>0 && +t<=5))
  assert.equal(track.at(-1)[4],'5')
  const metrics = (await download('评估指标 CSV','first.csv')).toString()
  assert.match(metrics,/路口,[^,]+,,720,,,0,A,/)
  assert.match(metrics,/车道,[^,]+,[^,]+,720,720,/)
  const count = () => Number(sql("SELECT count(*) FROM rpt_evaluation_report"))
  let original
  const fail = async (patch,reason) => {
    await page.route('**/api/reports/export',route=>{
      const body = route.request().postDataJSON()
      original ??= structuredClone(body)
      patch(body.heatmapConfig,body.flightLineData,body)
      return route.continue({postData:JSON.stringify(body)})
    },{times:1})
    await button('导出 PDF 并归档').click()
    await panel.getByRole('alert').waitFor()
    assert.match(await panel.getByRole('alert').innerText(),reason)
    assert.equal(count(),0)
  }
  await fail(config=>config.projectVersion++,/工程版本/)
  await fail(config=>config.windowEnd=10,/车道指标时段/)
  await fail(config=>config.heatmapImage='invalid',/截图无效/)
  await fail((_,result)=>result.stats.windowEnd=10,/仿真结果时段/)
  await fail((_,result)=>result.samples[0].time=99,/轨迹采样无效/)

  await fail((_,result)=>result.samples[0].laneId='missing',/轨迹采样无效/)
  await fail((_,result)=>result.samples[0].time=0,/轨迹采样无效/)
  await fail((_,result)=>result.samples[0].reverse=true,/轨迹采样无效/)
  await fail((config,result)=>result.samples[0].segmentId=config.segmentMetrics[1].segmentId,/轨迹采样无效/)
  await fail((_,result)=>result.options.runtime.speedLimit++,/仿真参数/)
  await fail((_,result,body)=>Object.assign(body.intersectionLos[0],{sampleCount:2,averageDelay:12,grade:'A'}),/路口车次/)
  await fail((_,result,body)=>body.laneMetrics[0].approaches[0].nodeId='missing',/信控进口/)
  await fail((_,result,body)=>body.intersectionLos[0].approachDelays[0].fromSegmentId='missing',/进口路段/)
  await fail(config=>delete config.projectVersion,/工程版本/)
  await fail(config=>config.segmentMetrics[0].segmentId='missing',/路段指标/)

  const headers = { Authorization:'Bearer '+await page.evaluate(()=>localStorage.getItem('urbanmicro_jwt')) }
  const url = new URL('/api/reports/',page.url()).href
  const send = data => page.request.post(url+'generate',{headers,data})
  const guest = {username:'report_guest',password:randomUUID()}
  assert.equal((await page.request.post(new URL('/api/auth/register',url).href,{data:guest})).status(),200)
  const login = await page.request.post(new URL('/api/auth/login',url).href,{data:guest})
  const other = {Authorization:'Bearer '+(await login.json()).data.token}
  for (const path of ['generate','export']) {
    assert.equal((await page.request.post(url+path,{headers:other,data:original})).status(),404)
  }
  const bad = structuredClone(original)
  bad.heatmapConfig.heatmapImage='invalid'
  assert.equal((await send(bad)).status(),400)
  const large = structuredClone(original)
  large.heatmapConfig.legend='x'.repeat(2_010_000-JSON.stringify(original).length)
  assert.equal((await send(large)).status(),400)
  large.heatmapConfig.legend='测'.repeat(710_000)
  assert.equal((await send(large)).status(),413)
  assert.equal(count(),0)
  // 客户端等级是派生字段。正确的原始采样应能重试并按服务端复算结果重开。
  await page.route('**/api/reports/export',route=>{
    const body = route.request().postDataJSON()
    body.intersectionLos[0].grade='F'
    body.heatmapConfig.segmentMetrics[0].los='F'
    return route.continue({postData:JSON.stringify(body)})
  },{times:1})
  const pdf = await download('重试','first.pdf')
  assert.equal(pdf.subarray(0,5).toString(),'%PDF-')
  await panel.locator('.entry').waitFor()
  assert.equal(count(),1)
  assert.equal(sql(`SELECT intersection_los->0->>'grade',heatmap_config->'segmentMetrics'->0->>'los',
    jsonb_array_length(flight_line_data->'samples') FROM rpt_evaluation_report`),'A|A|'+track.length)
  await panel.screenshot({path:dir+'panel.png'})
  await panel.getByText('关闭',{exact:true}).click()
  await page.getByTitle('重置仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='IDLE')
  const next = await save()
  assert.equal((await send(original)).status(),409)
  assert.equal(count(),1)
  await page.reload()
  await ready(2)
  assert.deepEqual(await page.evaluate(()=>sim.options()),saved.ruleData.simulation)
  await open()
  const entry = panel.locator('.entry')
  assert.equal(await entry.count(),1)
  assert.match(await entry.innerText(),new RegExp('v'+saved.version+' · 0–5 秒 · LOS A · 0.0 秒/车'))
  assert.equal((await download('指标 CSV','again.csv')).toString(),metrics)
  assert.deepEqual(await download('轨迹 CSV','again-track.csv'),trajectory)
  const again = await download('下载 PDF','again.pdf')
  assert.equal(again.subarray(0,5).toString(),'%PDF-')
  await panel.getByText('关闭',{exact:true}).click()
  await page.evaluate(()=>{ window.nowMs=0; performance.now=()=>window.nowMs })
  await page.getByTitle('开始仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='RUNNING')
  await page.evaluate(()=>{window.nowMs=10000})
  await page.waitForFunction(()=>sim.currentTime===10)
  await open()
  await download('导出 PDF 并归档','empty.pdf')
  await page.waitForFunction(()=>document.querySelectorAll('dialog[open] .entry').length===2)
  assert.match(await entry.first().innerText(),/5–10 秒 · 无评级/)
  assert.equal(count(),2)
  assert.equal(sql(`SELECT count(*) FROM rpt_evaluation_report WHERE intersection_los='[]'
    AND flight_line_data->'stats'->'averageDelay'='null'`),'1')
  // 构造无轨迹、等级矛盾的 E03 历史行。按保留的均值重新显示，读取不应回填数据库。
  sql(`UPDATE rpt_evaluation_report SET flight_line_data='{}',
    intersection_los=jsonb_set(intersection_los,'{0,grade}','"F"')
    WHERE heatmap_config->>'windowEnd'='5'`)
  await button('刷新').click()
  await panel.getByRole('status').waitFor({state:'hidden'})
  assert.equal(await entry.last().getByText('轨迹 CSV').count(),0)
  const [old] = await Promise.all([page.waitForEvent('download'),entry.last().getByText('指标 CSV').click()])
  await old.saveAs(dir+'old.csv')
  assert.equal(readFileSync(dir+'old.csv','utf8'),metrics)
  const [legacyPdf] = await Promise.all([page.waitForEvent('download'),entry.last().getByText('下载 PDF').click()])
  await legacyPdf.saveAs(dir+'old.pdf')
  assert.equal(readFileSync(dir+'old.pdf').subarray(0,5).toString(),'%PDF-')
  assert.equal(sql("SELECT intersection_los->0->>'grade' FROM rpt_evaluation_report WHERE flight_line_data='{}'"),'F')
  // 单独构造 D107 同窗的两车次，客户端报 A。此用例检验派生计算，不声称重放了车辆。
  const pair = structuredClone(original)
  pair.heatmapConfig.projectVersion=next.version
  const lane=pair.laneMetrics[0]
  Object.assign(lane.approaches[0],{count:2,delaySeconds:24})
  Object.assign(lane,{avgDelay:12,throughput:1440,pcuPerHour:1440,congestionRatio:.8})
  Object.assign(pair.intersectionLos[0],{sampleCount:2,averageDelay:12,throughput:1440,grade:'A'})
  pair.intersectionLos[0].approachDelays[0].delay=12
  Object.assign(pair.heatmapConfig.segmentMetrics[0],{delay:12,volume:1440,volumeCapacity:.4,peakLaneRatio:.8,los:'A'})
  Object.assign(pair.flightLineData.stats,{averageDelay:12,delaySamples:2,totalVehicles:2})
  pair.flightLineData.samples=pair.flightLineData.samples.flatMap(p=>[p,{...p,id:'v_2'}])
  const response=await send(pair)
  assert.equal(response.status(),200)
  const summary=(await response.json()).data
  for (const suffix of ['','/download','/download-pdf']) {
    assert.equal((await page.request.get(url+summary.id+suffix,{headers:other})).status(),404)
  }
  assert.equal(summary.networkLOS,'B')
  assert.equal(summary.averageDelay,12)
  assert.equal(sql(`SELECT intersection_los->0->>'grade',heatmap_config->'segmentMetrics'->0->>'los'
    FROM rpt_evaluation_report WHERE id='${summary.id}'`),'B|B')
  await button('刷新').click()
  await entry.first().getByText(/LOS B · 12.0 秒/).waitFor()
  for (const [action,file] of [['指标 CSV','pair.csv'],['下载 PDF','pair.pdf']]) {
    const [item] = await Promise.all([page.waitForEvent('download'),entry.first().getByText(action).click()])
    await item.saveAs(dir+file)
  }
  assert.match(readFileSync(dir+'pair.csv','utf8'),/路口,[^,]+,,1440,,,12,B,/)
  assert.equal(readFileSync(dir+'pair.pdf').subarray(0,5).toString(),'%PDF-')
  await panel.getByText('关闭',{exact:true}).click()
  await page.getByTitle('重置仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='IDLE')
  await page.evaluate(()=>{
    rules.removeTrafficLight([...rules.trafficLights.keys()][0])
    window.nowMs=0
  })
  const unlit=await save()
  await page.getByTitle('开始仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='RUNNING')
  await page.evaluate(()=>{window.nowMs=5000})
  await page.waitForFunction(()=>sim.currentTime===5)
  await page.getByTitle('服务水平评级',{exact:true}).click()
  await page.locator('.legend-title').filter({hasText:'路段 LOS'}).waitFor()
  await open()
  await download('导出 PDF 并归档','unlit.pdf')
  await entry.first().getByText(/无评级/).waitFor()
  assert.equal(sql(`SELECT count(*) FROM rpt_evaluation_report WHERE heatmap_config->>'projectVersion'='${unlit.version}'
    AND intersection_los='[]' AND jsonb_array_length(flight_line_data->'samples')>0
    AND NOT EXISTS(SELECT FROM jsonb_array_elements(heatmap_config->'segmentMetrics') m
      WHERE m->>'delay' IS NOT NULL OR m->>'los' IS NOT NULL)`),'1')
  // 在同一无灯工程停止发车，完整的零轨迹窗仍可归档。
  await panel.getByText('关闭',{exact:true}).click()
  await page.getByTitle('重置仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='IDLE')
  await page.evaluate(()=>{
    sim.setODMatrix({pairs:sim.odMatrix.pairs.map(pair=>({...pair,volumePerHour:0}))})
    window.nowMs=0
  })
  const idle=await save()
  await page.getByTitle('开始仿真',{exact:true}).click()
  await page.waitForFunction(()=>sim.state==='RUNNING')
  await page.evaluate(()=>{window.nowMs=5000})
  await page.waitForFunction(()=>sim.currentTime===5)
  await open()
  await download('导出 PDF 并归档','idle.pdf')
  await entry.first().getByText(new RegExp('v'+idle.version+' .*无评级')).waitFor()
  assert.equal(sql(`SELECT count(*) FROM rpt_evaluation_report WHERE heatmap_config->>'projectVersion'='${idle.version}'
    AND intersection_los='[]' AND flight_line_data->'samples'='[]'
    AND flight_line_data->'stats'->'averageSpeed'='null'`),'1')
  assert.deepEqual(errors,[])
  console.log('E03 OK: samples',track.length,'metrics',metrics.split('\r\n').length-1,'PDF bytes',pdf.length,again.length)
})

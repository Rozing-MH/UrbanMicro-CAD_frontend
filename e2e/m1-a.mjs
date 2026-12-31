import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { runProjectTest } from './project-browser.mjs'
import { projectChecks, scene } from './project-checks.mjs'
import { checkRenderedPaths } from './render-checks.mjs'

const output = new URL('./.cache/m1-a/', import.meta.url)
const title = 'M1-A 河湾街区'
const volume = 1800

// Check both incidence and the physical lane receiving the speed limit.
function checkBlock({topologyData:t,ruleData:r}, pair, degree, wide, linked) {
  const {nodes,segments,lanes,halfEdges} = t
  const count = degree === 4 ? 7 : 6
  assert.equal(segments.length,count)
  assert.equal(nodes.length,count)
  assert.equal(lanes.length,count*2 + (wide ? 2 : 0))
  assert.equal(halfEdges.length,count*2)
  for (const n of nodes) {
    const incident = segments.filter(s => s.startNodeId === n.id || s.endNodeId === n.id)
    assert.ok(incident.length)
    assert.deepEqual([...n.connectedSegmentIds].sort(),incident.map(s => s.id).sort())
  }
  // Screen projection onto a segment can shift a planned coordinate by micrometres.
  const node = (x,y) => nodes.find(n => Math.hypot(n.position.x-x,n.position.y-y) < 0.001)
  const cross = node(-45,0), tee = node(45,0)
  assert.equal(cross.connectedSegmentIds.length,degree)
  assert.equal(tee.connectedSegmentIds.length,3)
  assert.equal(!!node(-45,-65),degree === 4)
  const curve = segments.find(s => s.controlPoint)
  assert.deepEqual(curve.controlPoint,{x:0,y:100})
  assert.equal(curve.startNodeId,node(-45,65).id)
  assert.equal(curve.endNodeId,node(45,65).id)
  assert.ok(curve.centerLine.length > 2)
  const ids = [pair.fromNodeId,cross.id,tee.id,pair.toNodeId]
  const main = ids.slice(1).map((id,i) => segments.find(s => s.startNodeId === ids[i] && s.endNodeId === id))
  main.forEach((s,i) => assert.ok(Math.abs(s.length-[75,90,75][i]) < 0.001))
  const limits = r.ruleSets.flatMap(s => s.laneRestrictions.map(l => [l.laneId,l.restriction.speedLimit]))
  const expected = main.map((s,i) => s.id + (wide && i === 0 ? ':lane:1' : ':lane:0'))
  assert.deepEqual(limits.sort(),expected.map(id => [id,30]).sort())
  for (const s of segments) {
    const dirs = lanes.filter(l => l.segmentId === s.id).map(l => l.direction).sort()
    assert.deepEqual(dirs,wide && s === main[0] ? ['BACKWARD','BACKWARD','FORWARD','FORWARD'] : ['BACKWARD','FORWARD'])
  }
  for (const id of expected) assert.equal(lanes.find(l => l.id === id).direction,'FORWARD')
  assert.deepEqual(r.odConfig.pairs,[pair])
  const links = r.ruleSets.flatMap(s => s.laneConnectors.map(c => [c.fromLaneId,c.toLaneId]))
  assert.deepEqual(links,linked ? [[main[0].id+':lane:0',main[1].id+':lane:0']] : [])
}

async function playback(page,shot) {
  const play = () => page.getByTitle('开始仿真').click()
  const sample = () => page.evaluate(() => {
    const meshes = world.children.filter(o => o.isInstancedMesh && o.userData.vehicleBody)
    return [sim.currentTime,sim.vehicleCount,sim.getVehicleView()[0],
      meshes.reduce((sum,m) => sum+m.count,0),meshes.find(m => m.count)?.instanceMatrix.array[12]]
  })
  await play()
  await page.waitForFunction(() => sim.state === 'RUNNING' && sim.vehicleCount > 0 &&
    world.children.some(o => o.isInstancedMesh && o.userData.vehicleBody && o.count),
    null,{timeout:45000})
  const [time,,,count,x] = await sample()
  assert.ok(count > 0 && Number.isFinite(x))
  await page.waitForFunction(t => sim.currentTime > t+0.5,time)
  await page.getByTitle('暂停仿真').click()
  await page.waitForFunction(() => sim.state === 'PAUSED')
  const paused = await sample()
  assert.ok(paused[2] > 0 && Number.isFinite(paused[4]) && paused[4] !== x)
  await shot('07-paused')
  await page.waitForTimeout(250)
  assert.deepEqual(await sample(),paused)
  await play()
  await page.waitForFunction(() => sim.state === 'RUNNING')
  assert.ok((await sample())[0] >= paused[0])
  await page.waitForFunction(([t,,p]) => sim.currentTime > t && sim.getVehicleView()[0] > p,paused)
  await page.getByTitle('重置仿真').click()
  await page.waitForFunction(() => sim.state === 'IDLE')
  assert.deepEqual((await sample()).slice(0,4),[0,0,0,0])
  console.log('Worker moved, paused at',paused[0],'s with',paused[1],'vehicle(s), resumed and reset')
}

async function exercise(page,base,sql) {
  page.setDefaultTimeout(15000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('response', r => {
    if (r.status() >= 400) errors.push([new URL(r.url()).pathname,r.status()])
  })
  const {key,click,ready,current,save,api,history} = projectChecks(page)
  const shot = async name => {
    await page.screenshot({path:fileURLToPath(new URL(name+'.png',output)),animations:'disabled'})
    console.log(name)
  }
  const download = async (file,saved) => {
    const pending = page.waitForEvent('download')
    await page.getByTitle('导出工程').click()
    const path = fileURLToPath(new URL(file,output))
    await (await pending).saveAs(path)
    const data = JSON.parse(await readFile(path,'utf8'))
    assert.equal(data.name,title)
    assert.deepEqual(scene(data),scene(saved))
    return path
  }
  const status = () => page.evaluate(() => [editor.historyPointer,editor.historyLength,road.topologyVersion,rules.ruleVersion])
  const draw = async (start,end,n) => {
    await key('d')
    await click(...start)
    await click(...end)
    await ready(n)
    await key('Escape')
  }
  const snap = async (x,y,label) => {
    await page.mouse.move(...await page.evaluate(p => point(...p),[x,y]))
    await page.locator('.hud-snap').filter({hasText:label}).waitFor()
    await click(x,y)
  }
  const fill = async (label,value) => {
    const field = page.getByPlaceholder(label)
    await field.fill(String(value))
    await field.blur()
  }
  await mkdir(output,{recursive:true})
  await page.goto(base+'login')
  await page.locator('.tab').last().click()
  await page.locator('input[type=text]').fill('m1_demo')
  await page.locator('input[type=email]').fill('m1@example.invalid')
  await page.locator('input[type=password]').fill(randomUUID())
  await page.locator('.submit-btn').click()
  await page.getByText('+ 新建项目').click()
  await page.getByPlaceholder('例：东城区改造方案').fill(title)
  await page.getByRole('button',{name:'创建',exact:true}).click()
  await ready(0)
  const id = '/'+new URL(page.url()).pathname.split('/').at(-1)
  const initial = await api(id)
  assert.equal((await current()).topologyData.nodes.length,0)
  await page.getByText('默认双车道').click()
  await draw([-120,0],[120,0],1)
  await key('v')
  await click(-80,0)
  const speed = page.locator('.rule-row input[type=number]').first()
  await speed.fill('30')
  await speed.blur()
  await page.waitForFunction(() => rules.laneRestrictions.size === 1)
  const [ab] = (await current()).topologyData.segments
  assert.equal(ab.length,240)
  const pair = {fromNodeId:ab.startNodeId,toNodeId:ab.endNodeId,volumePerHour:volume}
  await page.getByTitle('仿真参数').click()
  await page.getByText('添加 OD',{exact:true}).click()
  await fill('起点节点',pair.fromNodeId)
  await fill('终点节点',pair.toNodeId)
  await fill('流量/时',volume)
  const v1 = await save()
  assert.ok(v1.version > initial.version)
  assert.deepEqual(v1.ruleData.odConfig.pairs,[pair])
  assert.deepEqual(v1.ruleData.ruleSets.flatMap(s => s.laneRestrictions.map(l => [l.laneId,l.restriction.speedLimit])),[[ab.id+':lane:0',30]])
  assert.deepEqual(v1.topologyData.lanes.map(l => l.direction),['FORWARD','BACKWARD'])
  assert.deepEqual(await api(id),v1)
  await shot('01-main')
  const mainFile = await download('v1.json',v1)
  await page.getByTitle('横断面模板').click()

  await draw([-45,-65],[-45,65],4)
  await snap(45,0,'分段')
  await click(45,65)
  await ready(6)
  await key('Escape')
  await key('c')
  await snap(-45,65,'节点')
  await snap(45,65,'节点')
  await click(0,100)
  await ready(7)
  await key('Escape')
  const block = await current()
  checkBlock(block,pair,4,false,false)
  const idle = await status()
  await page.locator('.draw-mode-btn').filter({hasText:'直线'}).click()
  await click(75,-60)
  await page.mouse.move(...await page.evaluate(() => point(110,-40)))
  assert.notEqual(await page.evaluate(() => road.drawingContext.state),'IDLE')
  await key('Escape')
  assert.equal(await page.evaluate(() => road.drawingContext.state),'IDLE')
  assert.deepEqual(await current(),block)
  assert.deepEqual(await status(),idle)
  await key('v')
  await checkRenderedPaths(page)
  await shot('02-block')

  await page.getByText('城市主干路（含公交车道）').click()
  await key('u')
  await click(-85,0)
  await page.waitForFunction(() => road.lanes.size === 16)
  const upgraded = await current()
  checkBlock(upgraded,pair,4,true,false)
  async function connect(from, to, index, count) {
    await key('l')
    for (const [x,laneIndex] of [[from,index],[to,0]]) {
      await click(x,0)
      const anchor = await page.evaluate(index => {
        const mesh = world.children.find(o => o.userData.laneAnchor?.laneIndex === index)
        return point(mesh.position.x,mesh.position.z,mesh.position.y)
      },laneIndex)
      await page.mouse.click(...anchor)
    }
    await page.waitForFunction(n => rules.laneConnectors.size === n,count)
  }
  await connect(-90,15,0,1)
  const connected = await current()
  checkBlock(connected,pair,4,true,true)
  const before = await status()
  await page.getByText('默认双车道').click()
  await key('u')
  await click(-85,0)
  const toast = page.locator('.toast').filter({hasText:/#1.*连接器/})
  await toast.waitFor()
  await shot('03-conflict')
  await toast.click()
  assert.deepEqual(await status(),before)
  assert.deepEqual(await current(),connected)
  await key('b')
  await click(-45,-45)
  await page.getByRole('button',{name:'确认删除'}).click()
  await ready(6)
  await key('v')
  const deleted = await current()
  checkBlock(deleted,pair,3,true,true)
  await checkRenderedPaths(page)
  await shot('04-deleted')

  const [end] = await status()
  for (const controls of ['toolbar','keyboard']) {
    for (const [offset,expected] of [[1,connected],[2,upgraded],[3,block],[2,upgraded],[1,connected],[0,deleted]]) {
      const undo = (await status())[0] > end-offset
      if (controls === 'toolbar') await page.getByTitle(undo ? '撤销 (Ctrl+Z)' : '重做 (Ctrl+Y)').click()
      else await key(undo ? 'Control+z' : 'Control+y')
      await page.waitForFunction(p => editor.historyPointer === p,end-offset)
      assert.deepEqual(await current(),expected)
    }
    console.log(controls,'undo 3, redo 3 OK')
  }
  const v2 = await save()
  assert.ok(v2.version > v1.version)
  assert.deepEqual(scene(v2),deleted)
  const blockFile = await download('v2.json',v2)
  const records = await history(id,v1,v2)
  const reopen = async () => {
    await page.getByTitle('退出编辑器').click()
    await page.locator('.project-card').getByText(title,{exact:true}).click()
    await ready(6)
    assert.deepEqual(await current(),deleted)
    assert.equal(await page.evaluate(() => projectStore.isDirty),false)
    await checkRenderedPaths(page)
  }
  await reopen()
  await shot('05-reopened')
  await draw([120,0],[160,0],7)
  const edited = await current()
  assert.ok(edited.topologyData.segments.some(s => s.startNodeId === pair.toNodeId && s.length === 40))
  assert.equal(await page.evaluate(() => projectStore.isDirty),true)
  await key('Control+z')
  await ready(6)
  assert.deepEqual(await current(),deleted)

  await page.getByTitle('历史版本').click()
  const row = page.locator('.snapshot-item').filter({hasText:'v'+v1.version})
  page.once('dialog',d => d.accept())
  await row.getByRole('button',{name:'加载到本地'}).click()
  await ready(1)
  await page.getByText(/已加载 .* 到本地，尚未保存到服务器/).waitFor()
  await page.locator('[title=未保存修改]').waitFor()
  assert.deepEqual(await current(),scene(v1))
  assert.deepEqual(await api(id),v2)
  await shot('06-local')
  page.once('dialog',d => d.accept())
  await reopen()

  const other = '/'+(await api('','POST',{name:'M1-A 独立恢复'})).id
  const first = await api(other+'/snapshot','PUT',{...scene(v1),baseVersion:1})
  const second = await api(other+'/snapshot','PUT',{...deleted,baseVersion:first.version})
  assert.deepEqual(scene(first),scene(v1))
  assert.deepEqual(scene(second),deleted)
  const copies = await history(other,first,second)
  assert.notEqual(copies[1].id,records[1].id)
  const restored = await api(other+'/snapshots/'+copies[1].id+'/restore?baseVersion='+second.version,'POST')
  assert.equal(restored.version,second.version+1)
  assert.deepEqual(scene(restored),scene(v1))
  assert.deepEqual(await api(other),restored)
  assert.deepEqual(await history(other,first,second),copies)
  await page.goto(base+'editor'+other)
  await ready(1)
  assert.deepEqual(await current(),scene(v1))
  console.log('Independent restore',second.version,'->',restored.version)
  for (const [file,saved] of [[blockFile,v2],[mainFile,v1]]) {
    const chooser = page.waitForEvent('filechooser')
    if (await page.locator('.dirty-dot').count()) page.once('dialog',d => d.accept())
    await page.getByTitle('导入工程').click()
    await (await chooser).setFiles(file)
    await ready(saved.topologyData.segments.length)
    assert.deepEqual(await current(),scene(saved))
    assert.equal(await page.evaluate(() => projectStore.isDirty),true)
    assert.deepEqual(await api(other),restored)
  }
  page.once('dialog',d => d.accept())
  await reopen()
  // 原样例只有公交进口到中段的连接，第二个路口未连接。
  await page.getByTitle('开始仿真').click()
  await page.waitForFunction(() => sim.stats.unserved.NO_ROUTE > 0,null,{timeout:45000})
  assert.deepEqual(await page.evaluate(() => [sim.vehicleCount, sim.stats.totalVehicles, sim.stats.completedVehicles]),[0,0,0])
  await page.getByTitle('重置仿真').click()
  await page.waitForFunction(() => sim.state === 'IDLE')
  await page.getByTitle('隐藏评估视图').click()
  assert.deepEqual(await current(),deleted)
  console.log('S01 incomplete block OD rejected')
  // 临时补齐普通车道的两处连接，不改样例和历史快照。
  for (const [from,to,index,count] of [[-90,15,1,2],[15,90,0,3]]) {
    await connect(from,to,index,count)
    await key('v')
  }
  await playback(page,shot)
  await page.getByTitle('隐藏评估视图').click()
  for (const count of [2,1]) {
    await key('Control+z')
    await page.waitForFunction(n => rules.laneConnectors.size === n,count)
  }
  assert.deepEqual(await current(),deleted)
  assert.deepEqual(await api(id),v2)
  assert.deepEqual(await history(id,v1,v2),records)
  const counts = sql('SELECT p.version,count(*) FROM prj_project p JOIN prj_snapshot s ON p.id=s.project_id GROUP BY p.id ORDER BY p.version')
  assert.deepEqual(counts.split(/\r?\n/),[v2.version+'|2',restored.version+'|2'])
  assert.deepEqual(errors,[])
  console.log('M1-A OK, project versions / snapshot counts:',counts)
}

await runProjectTest(async (page,base,sql) => {
  try {
    await exercise(page,base,sql)
  } catch (err) {
    if (page.url().includes('/editor/')) {
      console.error(await page.evaluate(() => ({
        tool:editor.activeTool, mode:road.drawingContext.mode, state:road.drawingContext.state,
        nodes:[...road.nodes.values()].map(n => n.position), segments:road.segments.size,
        hint:document.querySelector('.draw-hud,.toast')?.textContent,
      })))
      await page.screenshot({path:fileURLToPath(new URL('failure.png',output))})
    }
    throw err
  }
})

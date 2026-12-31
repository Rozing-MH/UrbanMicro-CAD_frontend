import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { runProjectTest } from './project-browser.mjs'
import { fileURLToPath } from 'node:url'

import { scenes as seed } from '../../Backend/scripts/schema.mjs'

async function register(page,base,name) {
  await page.goto(base+'login')
  await page.locator('.tab').last().click()
  await page.locator('input[type=text]').fill(name)
  await page.locator('input[type=email]').fill(name+'@example.invalid')
  await page.locator('input[type=password]').fill(randomUUID())
  await page.locator('.submit-btn').click()
  await page.getByText('+ 新建项目').waitFor()
}

const cases = [
  ['标准十字路口','BASIC_INTERSECTION',4,12,1],
  ['标准T型路口','BASIC_INTERSECTION',3,8,0],
  ['标准环岛','ROUNDABOUT',4,8,0],
  ['2+4潮汐断面','CUSTOM',2,26,0],
  ['3+1公交专用断面','CUSTOM',2,21.5,0],
  ['苜蓿叶立交','CLOVERLEAF',18,13,0],
  ['菱形立交','DIAMOND',10,12,2],
  ['涡轮立交','TURBINE',26,13,0],
  ['中式高架','VIADUCT',15,20,1],
  ['个人十字','CUSTOM',4,12,1],
  ['空白场景','CUSTOM',0,0,0],
]

async function load(page, name, category, count) {
  await page.getByTitle('项目资源').click()
  await page.locator('.category-select').selectOption(category)
  const button = page.locator('.asset-load-btn').filter({hasText:name})
  await button.evaluate((button,count) => {
    window.elapsed = null
    const old = road.segments
    button.addEventListener('click', () => {
      const start = performance.now()
      const previous = world.onAfterRender
      world.onAfterRender = function (...args) {
        previous.apply(this,args)
        if (road.segments === old || road.segments.size !== count || !projectStore.isDirty) return
        const meshes = world.children.filter(o => o.userData.segmentId && !o.userData.isRoadMarking && o.isMesh)
        if (meshes.length !== count || ![...road.segments.values()].every(s =>
          s.meshData?.positions.length && meshes.some(o => o.userData.segmentId === s.id &&
            o.geometry.attributes.position.count > 0))) return
        window.elapsed = performance.now() - start
        world.onAfterRender = previous
      }
    }, {once:true,capture:true})
  }, count)
  page.once('dialog',d=>d.accept())
  await button.click()
  await page.waitForFunction(()=>window.elapsed !== null)
  const elapsed = await page.evaluate(()=>window.elapsed)
  console.log(name,count,'segments',elapsed.toFixed(1),'ms')
  assert.ok(elapsed <= 3000)
  assert.deepEqual(await page.evaluate(()=>[editor.historyLength,road.selectedSegmentIds.size]),[0,0])
}

async function edit(page,s) {
  const [a,b] = [s.centerLine[0],s.centerLine.at(-1)]
  const p = await page.evaluate(([x,y,z]) => point(x,y,z), [(a.x+b.x)/2,(a.y+b.y)/2,0])
  await page.mouse.click(...p)
  await page.waitForFunction(id=>road.selectedSegmentIds.has(id),s.id)
  const speed = page.locator('.rule-row input[type=number]').first()
  await speed.fill('30')
  await speed.blur()
  const key = s.id+':lane:0'
  await page.waitForFunction(id=>rules.laneRestrictions.get(id)?.speedLimit===30,key)
  await page.getByTitle('横断面模板').click()
  await page.locator('.toggle-editor-btn').click()
  const panel = page.locator('.cross-section-editor')
  await panel.getByText('添加车道').click()
  await panel.locator('.one-way input').uncheck()
  await panel.locator('.apply-btn').click()
  await page.waitForFunction(([id,n])=>road.getSegment(id)?.profile.lanes.length===n,[s.id,s.profile.lanes.length+1])
  const start = s.id === 's_n_rn'
  const elev = page.locator('.prop-row').filter({hasText:start?'起点高程':'终点高程'}).locator('input')
  await elev.fill('1')
  await elev.blur()
  await page.waitForFunction(()=>editor.historyLength===3)
  const changed = await page.evaluate(()=>readScene())
  const seg = changed.topologyData.segments.find(t=>t.id===s.id)
  assert.equal(seg.elevation[start?'startZ':'endZ'],1)
  assert.equal(changed.topologyData.nodes.find(n=>n.id===(start?s.startNodeId:s.endNodeId)).elevation,1)
  assert.equal(changed.ruleData.ruleSets.flatMap(r=>r.laneRestrictions).find(r=>r.laneId===key).restriction.speedLimit,30)
  for (const key of ['Control+z','Control+y']) {
    for (let i=0;i<3;i++) await page.keyboard.press(key)
    await page.waitForFunction(p=>editor.historyPointer===p,key==='Control+z'?-1:2)
    if (key==='Control+z') {
      assert.deepEqual(await page.evaluate(id=>readScene().topologyData.segments.find(s=>s.id===id),s.id),s)
    } else {
      const replay = await page.evaluate(()=>readScene())
      assert.deepEqual(replay.topologyData,changed.topologyData)
      assert.deepEqual(replay.ruleData,changed.ruleData)
    }
  }
  return changed
}

async function copy(page,name,changed) {
  const id = await page.evaluate(()=>projectStore.currentProject.id)
  await page.getByTitle('另存为').click()
  const dialog = page.getByRole('dialog')
  await dialog.locator('input').fill(name)
  await dialog.getByText('另存并打开').click()
  await page.waitForFunction(name=>projectStore.currentProject?.name===name &&
    [...road.segments.values()].every(s=>s.meshData),name)
  assert.notEqual(await page.evaluate(()=>projectStore.currentProject.id),id)
  const opened = await page.evaluate(()=>readScene())
  assert.deepEqual(opened.topologyData,changed.topologyData)
  assert.deepEqual(opened.ruleData,changed.ruleData)
}

async function sections(page) {
  await page.getByTitle('横断面模板').click()
  const profile = name => page.getByText(name,{exact:true})
  await profile('默认双车道').click()
  await page.locator('.toggle-editor-btn').click()
  const panel = page.locator('.cross-section-editor')
  await panel.getByText('添加车道').click()
  await panel.locator('.name-input').fill('个人三车道')
  await panel.locator('.save-btn').click()
  await profile('个人三车道').waitFor()
  await panel.locator('.icon-btn').click()
  await profile('默认双车道').click()
  const click = async x => {
    const p = await page.evaluate(x=>point(x,0),x)
    await page.mouse.move(...p)
    await page.mouse.click(...p)
  }
  await page.keyboard.press('d')
  await click(-40)
  await click(40)
  await page.waitForFunction(()=>road.segments.size===1)
  await page.keyboard.press('Escape')
  await page.keyboard.press('u')
  for (const [name,width,n,id] of [
    ['城市主干路（含公交车道）',19.5,4], ['完整街道（慢行友好）',15.1,4], ['默认双车道',10,2],
    ['单车道匝道',3.5,1], ['双车道匝道',7,2],
    ['桥面主路 · 双向四车道',18,4], ['集散道 · 双向四车道',15.55,4], ['集散道 · 双向两车道',8.55,2],
    ['街巷 · 双向两车道',9,2], ['街巷 · 双向两车道含单侧自行车道',11.5,3],
    ['辅路 · 单向单车道',5.5,1], ['辅路 · 单向单车道含自行车道',8,2], ['独立非机动车道 · 单向',3.5,1],
    ['加宽单车道匝道',4.5,1,'ramp-wide'],
    ['快速匝道 · 单向两车道',7.5,2,'ramp-fast'],
    ['三车道匝道',10.5,3,'ramp-3lane'],
    ['对向匝道 · 各一车道',7.6,2,'ramp-paired'],
    ['单向集散道 · 三车道',11.25,3,'collector-3'],
    ['双向集散道 · 六车道',22.6,6,'collector-6'],
    ['快速主线 · 双向四车道',16.0,4,'express-4'],
    ['快速主线 · 双向六车道',23.5,6,'express-6'],
    ['快速主线 · 双向八车道',31.0,8,'express-8'],
    ['快速主线 · 双向十车道',38.5,10,'express-10'],
    ['辅助车道 · 正三反二',19.1,5,'auxiliary-3-2'],
    ['辅助车道 · 正二反三',19.1,5,'auxiliary-2-3'],
    ['单向连接道 · 普通接缝',3.5,1,'link-1lane'],
    ['2+4潮汐断面',26,6], ['3+1公交专用断面',21.5,5], ['个人三车道',13.5,3],
  ]) {
    await profile(name).click()
    await click(0)
    await page.waitForFunction(({width,id})=>{
      const p = [...road.segments.values()][0].profile
      return p.totalWidth===width && (!id || p.id===id)
    },{width,id})
    assert.equal(await page.evaluate(()=>readScene().topologyData.lanes.length),n)
    if (['单车道匝道','双车道匝道'].includes(name)) {
      const scene = await page.evaluate(()=>readScene())
      assert.ok(scene.topologyData.lanes.every(l=>l.direction==='FORWARD' && l.width===3.5))
      await copy(page,name+'副本',scene)
      await page.getByTitle('横断面模板').click()
      await page.keyboard.press('u')
    }
    console.log('Section',name,width,'m',n,'lanes')
  }
  await copy(page,'个人断面副本',await page.evaluate(()=>readScene()))
  await profile('个人三车道').waitFor()
  await page.getByTitle('项目资源').click()
  await page.locator('.category-select').selectOption('CUSTOM')
  assert.equal(await page.locator('.asset-card').count(),4)
  assert.equal(await page.locator('.asset-card').filter({hasText:'个人三车道'}).count(),0)
  console.log('Twenty-nine section brushes, saved custom section and reopened copy OK')
}

await runProjectTest(async (page,base,sql) => {
  sql(seed)
  assert.equal(sql('SELECT count(*) FROM prj_template'),'62')
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(9000)
  await register(page,base,'p03_owner')
  // 真实库中现存的个人场景，使用新键。POST /templates 只保存断面。
  sql(`INSERT INTO prj_template (name,category,snapshot_data,user_id)
    SELECT '个人十字','CUSTOM',snapshot_data - 'key',(SELECT id FROM sys_user WHERE username='p03_owner')
    FROM prj_template WHERE name='标准十字路口'`)
  const templates = () => sql('SELECT jsonb_agg(t ORDER BY id) FROM prj_template t')
  const original = templates()
  await page.getByText('+ 新建项目').click()
  await page.getByPlaceholder('例：东城区改造方案').fill('P03 原工程')
  await page.locator('.confirm-btn').click()
  await page.waitForFunction(() => window.point && projectStore.currentProject)
  const originalProject = await page.evaluate(()=>projectStore.currentProject.id)
  for (const [name,category,count,width,lights] of cases) {
    try {
      const before = await page.evaluate(()=>projectStore.currentProject)
      await load(page,name,category,count)
      assert.deepEqual(await page.evaluate(()=>projectStore.currentProject),before)
      const scene = await page.evaluate(()=>readScene())
      const segments = scene.topologyData.segments
      assert.equal(scene.ruleData.ruleSets.filter(r=>r.trafficLight).length,lights)
      if (!count) {
        assert.equal(scene.topologyData.nodes.length + scene.ruleData.ruleSets.length,0)
        break
      }
      if (count < 10) {
        const [r] = scene.ruleData.ruleSets
        assert.equal(r.nodeControlMode,lights ? 'TRAFFIC_LIGHT' : category==='ROUNDABOUT' ? 'ROUNDABOUT' : 'YIELD')
        assert.equal(r.crosswalkEnabled,category!=='ROUNDABOUT')
      }
      const s = segments[0]
      assert.equal(s.profile.totalWidth,width)
      if (count >= 10) {
        assert.equal(segments.filter(s=>s.elevation.mode==='BRIDGE').length,category==='VIADUCT'?7:category==='DIAMOND'?3:5)
        assert.equal(new Set(segments.map(s=>JSON.stringify(s.centerLine))).size,count)
        for (const node of scene.topologyData.nodes) {
          assert.equal(node.polygonVertices.length,node.connectedSegmentIds.length === 1 ? 0 : node.connectedSegmentIds.length * 3)
        }
        await page.screenshot({path:fileURLToPath(new URL('./.cache/p03/'+category+'.png',import.meta.url))})
      }
      const changed = await edit(page,s)
      await copy(page,'副本 '+name,changed)
      assert.ok(templates()===original,'原始模板发生变化')
      assert.deepEqual(errors,[])
    } catch(e) {
      console.log(name,errors.slice(0,2),await page.evaluate(()=>[
        document.querySelector('.toast, [role=alert]')?.textContent,editor.historyPointer,
        road.segments.size,road.nodes.size,world.children.filter(o=>o.userData.segmentId && !o.userData.isRoadMarking && o.isMesh).length,
        [...road.selectedSegmentIds],document.querySelector('dialog[open]')?.textContent]))
      throw e
    }
  }
  await sections(page)
  const other = await page.context().browser().newPage()
  try {
    await register(other,base,'p03_other')
    const ids = sql("SELECT id FROM prj_template WHERE user_id IS NOT NULL").split(/\s+/)
    assert.equal(ids.length,2)
    const hidden = await other.evaluate(async ids => {
      const {default:api} = await import('/src/api/client.ts')
      const list = await api.get('/templates')
      const statuses = await Promise.all(ids.map(async id =>
        (await api.get('/templates/'+id,{validateStatus:()=>true})).status))
      return [list.data.data.length,...statuses]
    },ids)
    assert.deepEqual(hidden,[12,404,404])
  } finally { await other.close() }
  const source = await page.evaluate(async id=>{
    const {default:api} = await import('/src/api/client.ts')
    return (await api.get('/projects/'+id+'/snapshots')).data.data.total
  },originalProject)
  assert.equal(source,0)
  assert.deepEqual(errors,[])
  console.log('P03 OK')
})

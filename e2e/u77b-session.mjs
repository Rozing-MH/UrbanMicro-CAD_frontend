import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { runProjectTest } from './project-browser.mjs'
import { projectChecks } from './project-checks.mjs'
import { scenes } from '../../Backend/scripts/schema.mjs'

await runProjectTest(async (page, base, sql) => {
  sql(scenes)
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const owner = { username: 'draft_owner', password: randomUUID() }
  const guest = { username: 'draft_guest', password: randomUUID() }
  const request = (path, token, data, method = data ? 'POST' : 'GET') =>
    page.request.fetch(base + 'api/' + path, {
      method, data, headers: token ? { Authorization: 'Bearer ' + token } : {},
    })
  for (const user of [owner, { ...guest, email: 'legacy@example.invalid' }]) {
    assert.equal((await request('auth/register', null, user)).status(), 200)
  }
  async function login(user) {
    const response = await request('auth/login', null, user)
    assert.equal(response.status(), 200)
    return (await response.json()).data.token
  }
  const a = await login(owner)
  const b = await login(guest)
  // U77-C 个人模板只影响所有者的目录，按模板行 UUID 删除。
  const getData = async (path, token) => {
    const response = await request(path, token)
    assert.equal(response.status(), 200)
    return (await response.json()).data
  }
  const catalogVersion = token => getData('templates/catalog/version', token)
  const initialVersion = await catalogVersion(a)
  assert.ok(initialVersion)
  assert.equal(await catalogVersion(b), initialVersion)
  const sections = await getData('templates?category=ROAD_SECTION', a)
  const profile = await getData('templates/cross-sections/bridge-4', a)
  const personal = await request('templates', a, {
    name: '个人桥面', profile: { ...profile, id: randomUUID() },
  })
  assert.equal(personal.status(), 200)
  const pathToTemplate = 'templates/' + (await personal.json()).data.id
  const added = await catalogVersion(a)
  assert.notEqual(added, initialVersion)
  assert.equal(await catalogVersion(b), initialVersion)
  assert.equal((await request('templates/' + sections[0].id, a, undefined, 'DELETE')).status(), 403)
  assert.equal((await request(pathToTemplate, b, undefined, 'DELETE')).status(), 403)
  assert.equal((await request(pathToTemplate, b)).status(), 404)
  assert.equal((await request(pathToTemplate, a)).status(), 200)
  assert.equal(await catalogVersion(a), added)
  assert.equal((await request(pathToTemplate, a, undefined, 'DELETE')).status(), 200)
  assert.equal((await request(pathToTemplate, a)).status(), 404)
  assert.equal(await catalogVersion(a), initialVersion)
  assert.equal(await catalogVersion(b), initialVersion)
  console.log('U77-C private template visibility, delete permissions and catalog versions OK')

  const create = async name => (await (await request('projects', a, { name })).json()).data.id
  const projectId = await create('权限')
  // 历史行直接放入临时库，不能靠省略版本绕过新归档校验。
  const report = { id: sql(`INSERT INTO rpt_evaluation_report(project_id,user_id,intersection_los)
    SELECT id,user_id,'{"old":{"controlDelay":12},"other":{"delay":16}}' FROM prj_project
    WHERE id='${projectId}' RETURNING id`) }
  assert.equal((await request('reports/generate', a, { projectId })).status(),400)
  const legacy = (await (await request('reports/' + report.id, a)).json()).data
  assert.equal(legacy.averageDelay,14)
  assert.equal(legacy.networkLOS,'B')
  assert.deepEqual(legacy.intersectionLos, {old:{controlDelay:12},other:{delay:16}})
  const endpoints = ['reports?projectId=' + projectId, ...['','/download','/download-pdf'].map(s => 'reports/' + report.id + s)]
  const statuses = token => Promise.all(endpoints.map(async path => (await request(path, token)).status()))
  assert.deepEqual(await statuses(a), [200,200,200,200])
  assert.deepEqual(await statuses(b), [404,404,404,404])
  assert.equal((await request('projects/' + projectId, a, undefined, 'DELETE')).status(), 200)
  const deleted = await statuses(a)
  console.log('After project deletion', deleted)
  assert.deepEqual(await statuses(b), [404,404,404,404])

  const id = await create('草稿')
  await page.goto(base + 'login')
  const [tab] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open('/login') })])
  await tab.waitForLoadState()
  const switchTo = token => tab.evaluate(t => localStorage.setItem('urbanmicro_jwt', t), token)
  await switchTo(a)
  await page.goto(base + 'editor/' + id)
  const { ready, click, key, current, save, api } = projectChecks(page)
  await ready(0)
  await page.getByText('默认双车道').click()
  await key('d')
  await click(-40,0)
  await click(40,0)
  await ready(1)
  await key('Escape')
  const draft = await current()
  const lock = page.getByRole('dialog', { name:'工程已锁定' })
  const tokenIs = token => page.evaluate(t => localStorage.getItem('urbanmicro_jwt') === t, token)
  // 在路由层暂扣真实的 401，待另一个标签登录后再交给拦截器。
  assert.equal((await request('auth/logout', a, {}, 'POST')).status(), 200)
  async function switchDuringSave(status, beforeRelease) {
    const delay = Promise.withResolvers()
    const intercepted = Promise.withResolvers()
    await page.route('**/snapshot', async route => {
      const response = await route.fetch()
      intercepted.resolve(response.status())
      await delay.promise
      await route.fulfill({ response })
    }, { times: 1 })
    await key('Control+s')
    assert.equal(await intercepted.promise, status)
    await switchTo(b)
    await beforeRelease?.()
    const done = page.waitForResponse(r => r.url().endsWith('/snapshot'))
    delay.resolve()
    await done
    await page.waitForFunction(() => !projectStore.isSaving)
  }
  await switchDuringSave(401)
  console.log('Guest token retained', await tokenIs(b))
  assert.equal(await tokenIs(b), true)
  await lock.waitFor()
  await key('Escape')
  assert.equal(await lock.isVisible(), true)
  assert.equal(await page.locator('.editor-page').isVisible(), false)
  const dismissed = new Promise(resolve => page.once('dialog', async dialog => {
    await dialog.dismiss()
    resolve(dialog.type())
  }))
  await lock.getByText('放弃草稿并离开').click()
  assert.equal(await dismissed, 'beforeunload')
  await lock.getByText('验证当前登录').click()
  await lock.getByRole('alert').filter({hasText:'原账号'}).waitFor()
  assert.equal(await tokenIs(b), true)
  assert.equal(await page.evaluate(() => projectStore.isDirty), true)
  assert.match(await page.evaluate(async () => {
    try { await projectStore.saveAs('禁止跨账号提交') } catch (error) { return error.message }
  }), /登录/)
  const fresh = await login(owner)
  const expires = Date.now() + 61_000
  await switchTo(fresh)
  await lock.getByText('验证当前登录').click()
  await lock.waitFor({state:'hidden'})
  assert.deepEqual(await current(), draft)
  await key('Control+z')
  await ready(0)
  await key('Control+y')
  await ready(1)
  // 等待测试 API 签发的一分钟令牌自然过期，不修改客户端时钟。
  console.log('Waiting for natural expiry')
  await sleep(Math.max(0, expires - Date.now()))
  const expired = page.waitForResponse(r => r.url().endsWith('/snapshot'))
  await key('Control+s')
  assert.equal((await expired).status(), 401)
  await lock.waitFor()
  assert.equal(await tokenIs(null), true)
  const reauth = async user => {
    await lock.getByLabel('用户名').fill(user.username)
    await lock.getByLabel('密码').fill(user.password)
    await lock.getByText('重新登录').click()
  }
  await reauth(guest)
  await lock.getByRole('alert').filter({hasText:'原账号'}).waitFor()
  assert.equal(await tokenIs(null), true)
  await reauth(owner)
  await lock.waitFor({state:'hidden'})
  assert.deepEqual(await current(), draft)
  assert.equal(await page.evaluate(() => projectStore.isDirty), true)
  assert.equal(sql('SELECT count(*) FROM prj_snapshot'), '0')
  assert.equal((await save()).version, 2)
  // 以新旧两种表示保存同一箭头，模拟升级前的规则副本与拓扑方向不符。
  const segment = draft.topologyData.segments[0]
  const lane = draft.topologyData.lanes.find(l => l.direction === 'FORWARD')
  const arrow = { nodeId: segment.endNodeId, laneId: lane.id, allowedDirections: ['LEFT'], isManualOverride: true }
  await page.evaluate(a => { road.setLaneArrow(a); projectStore.markDirty() }, arrow)
  const withArrow = await save()
  const index = withArrow.ruleData.ruleSets.findIndex(s => s.nodeId === arrow.nodeId)
  const path = '/' + id
  const record = (await api(path + '/snapshots')).records[0]
  sql(`UPDATE prj_snapshot SET snapshot_data=jsonb_set(snapshot_data,
    '{ruleData,ruleSets,${index},laneArrows,0,allowedDirections}', '["RIGHT"]') WHERE id='${record.id}'`)
  const old = await api(path + '/snapshots/3')
  const conflict = { topologyData: old.topologyData, ruleData: old.ruleData, baseVersion: 3 }
  await api(path + '/snapshot', 'PUT', conflict, 400)
  await api(path + '/save-as', 'POST', { name:'冲突副本', snapshot:conflict }, 400)
  await api(path + '/snapshots/' + record.id + '/restore?baseVersion=3', 'POST', undefined, 400)
  assert.deepEqual(await api(path), withArrow)
  assert.equal(sql('SELECT count(*) FROM prj_snapshot'), '2')
  assert.equal(sql('SELECT count(*) FROM prj_project'), '2')
  await page.evaluate(() => projectStore.loadSnapshot(projectStore.currentProject.id, 3))
  await page.getByRole('alert').filter({hasText:lane.id}).waitFor()
  const repaired = await save()
  assert.deepEqual(repaired.ruleData.ruleSets[index].laneArrows, [arrow])
  assert.deepEqual((await api(path + '/snapshots/3')).ruleData, old.ruleData)
  // 已落库的成功响应也不能清除锁定草稿。解锁后复用原基准，冲突仍可另存。
  const original = await page.evaluate(() => localStorage.getItem('urbanmicro_jwt'))
  await page.evaluate(() => projectStore.updateProjectMeta({description:'迟到确认'}))
  await switchDuringSave(200, async () => {
    await lock.waitFor()
    await switchTo(original)
    await lock.getByText('验证当前登录').click()
    await lock.waitFor({state:'hidden'})
  })
  assert.deepEqual(await page.evaluate(() => [projectStore.currentProject.version,projectStore.isDirty]), [4,true])
  await key('Control+s')
  await page.getByRole('alert').filter({hasText:'409'}).waitFor()
  const copy = await page.evaluate(() => projectStore.saveAs('保留草稿'))
  assert.equal((await api('/' + copy.id)).description, '迟到确认')
  assert.equal((await api(path)).version, 5)
  page.once('dialog', dialog => dialog.accept())
  await page.getByTitle('退出编辑器').click()
  await page.getByRole('button', { name: '退出', exact: true }).click()
  await page.waitForURL(base + 'login')
  assert.equal(await tokenIs(null), true)
  assert.deepEqual(deleted, [404,404,404,404])
  assert.deepEqual(errors, [])
  console.log('U77-B session and report access OK')
}, 5177, { shortSession: true })

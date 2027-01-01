import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { preview } from 'vite'
import { withCluster } from '../../Backend/scripts/p01.mjs'
import { upgradeCatalog, upgradeSections, upgrade } from '../../Backend/scripts/schema.mjs'

const current = realpathSync(process.env.Q02_CURRENT_DIST || new URL('../dist', import.meta.url))
const previousSql = readFileSync(process.env.Q02_PREVIOUS_SQL,'utf8')
const previous = realpathSync(process.env.Q02_PREVIOUS_DIST)
const jarPath = realpathSync(process.env.Q02_PREVIOUS_JAR)
assert.notEqual(current, previous)
assert.notEqual(realpathSync(process.env.P01_JAR), jarPath)
const password = randomUUID()
const name = 'Q02 路口'
let project, privateId, previousMetrics

// Serve unmodified build outputs. No source imports, injected stores or mocked requests.
async function client(target, dist, exercise) {
  const server = await preview({
    root: fileURLToPath(new URL('../', import.meta.url)), configFile: false, envFile: false,
    build: { outDir: dist },
    preview: {
      host: '127.0.0.1', port: 5177, strictPort: true,
      proxy: { '/api': { target, changeOrigin: true } },
      headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    },
  })
  let browser
  try {
    browser = await chromium.launch({channel: process.env.BROWSER_CHANNEL || 'chrome'})
    const page = await browser.newPage({viewport: {width: 1510, height: 910}})
    page.setDefaultTimeout(15000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    async function login(username, register = false) {
      await page.goto(server.resolvedUrls.local[0] + 'login')
      if (register) {
        await page.locator('.tab').last().click()
        if (dist === previous) await page.locator('input[type=email]').fill(username+'@example.invalid')
      }
      await page.locator('input[type=text]').fill(username)
      await page.locator('input[type=password]').fill(password)
      await page.locator('.submit-btn').click()
      await page.getByText('+ 新建项目').waitFor()
      assert.equal(await page.evaluate(() => crossOriginIsolated), true)
    }
    async function get(path, status = 200) {
      const result = await page.evaluate(async path => {
        const res = await fetch('/api' + path, {headers: {Authorization: 'Bearer ' + localStorage.getItem('urbanmicro_jwt')}})
        return {status: res.status, data: res.ok ? (await res.json()).data : null}
      }, path)
      assert.equal(result.status, status, path)
      return result.data
    }
    await exercise(page, get, login)
    assert.deepEqual(errors, [])
  } finally {
    await browser?.close()
    await server.close()
  }
}

async function save(page) {
  const saved = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/snapshot'))
  await page.getByTitle('保存项目 (Ctrl+S)').click()
  const response = await saved
  assert.equal(response.status(), 200)
  await page.locator('.dirty-dot').waitFor({state:'hidden'})
  return (await response.json()).data
}

// U77-E: use the rollback release's own writer. It kept trajectories local.
async function checkReport(page, create = false) {
  const panel = page.getByRole('dialog', {name:'评估导出与归档'})
  const entry = panel.locator('.entry')
  async function download(scope, name) {
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      scope.getByRole('button', {name, exact:true}).click(),
    ])
    return readFileSync(await file.path())
  }
  if (create) {
    await page.getByTitle('开始仿真', {exact:true}).click()
    await page.getByText(/^00:00:0[6-9]$/).first().waitFor()
  }
  await page.getByTitle('导出与归档').click()
  if (create) {
    const pdf = await download(panel, '导出 PDF 并归档')
    assert.equal(pdf.subarray(0,5).toString(), '%PDF-')
  }
  await entry.waitFor()
  assert.match(await entry.innerText(), /v2 · 0–5 秒/)
  assert.equal(await entry.getByText('轨迹 CSV', {exact:true}).count(), 0)
  const csv = await download(entry, '指标 CSV')
  assert.match(csv.toString(), /车道,/)
  if (create) previousMetrics = csv
  else assert.deepEqual(csv, previousMetrics)
  const pdf = await download(entry, '下载 PDF')
  assert.equal(pdf.subarray(0,5).toString(), '%PDF-')
  await panel.getByRole('button', {name:'关闭'}).click()
}

async function prepare(page, get, login) {
  await login('q02_owner', true)
  assert.equal((await get('/templates')).length, 9)
  await page.getByText('+ 新建项目').click()
  await page.getByPlaceholder('例：东城区改造方案').fill(name)
  await page.locator('.confirm-btn').click()
  await page.locator('.project-name').filter({hasText:name}).waitFor()
  await page.getByTitle('项目资源').click()
  await page.locator('.category-select').selectOption('BASIC_INTERSECTION')
  page.once('dialog', d => d.accept())
  await page.locator('.asset-load-btn').filter({hasText:'标准十字路口'}).click()
  await page.locator('.dirty-dot').waitFor()
  project = await save(page)
  assert.equal(project.topologyData.segments.length, 4)
  assert.ok(project.ruleData.ruleSets.some(r => r.trafficLight))
  await checkReport(page, true)
  console.log('Previous release created project v' + project.version)
}

async function reopen(page, get, login, migrate = false) {
  await login('q02_owner')
  const path = '/projects/' + project.id
  await page.locator('.project-card').filter({hasText:name}).click()
  await page.locator('.project-name').filter({hasText:name}).waitFor()
  await page.reload()
  await page.locator('.project-name').filter({hasText:name}).waitFor()
  await page.locator('canvas').first().waitFor()
  const active = await get(path)
  assert.equal(active.version, project.version)
  assert.deepEqual(active.topologyData, project.topologyData)
  assert.deepEqual(active.ruleData, project.ruleData)
  const history = await get(path + '/snapshots')
  assert.equal(history.total, migrate ? 1 : 2)
  const first = history.records.at(-1).version
  const historical = await get(path + '/snapshots/' + first)
  assert.equal(historical.topologyData.segments.length, 4)
  if (migrate) {
    await page.getByTitle('历史版本').click()
    page.once('dialog', d => d.accept())
    await page.locator('.snapshot-item').filter({hasText:'v'+first}).getByText('加载到本地').click()
    await page.locator('.dirty-dot').waitFor()
    project = await save(page)
    assert.equal(project.version, first + 1)
    assert.equal(project.topologyData.segments.length, 4)
    assert.ok(project.ruleData.ruleSets.some(r => r.trafficLight))
    assert.deepEqual(await get(path + '/snapshots/' + first), historical)
    await checkReport(page)
    return
  }
  await checkReport(page)
  assert.equal((await get('/templates')).length, 13)
  assert.equal((await get('/templates/' + privateId)).name, '个人十字')
  await page.getByTitle('项目资源').click()
  await page.locator('.category-select').selectOption('CUSTOM')
  page.once('dialog', d => d.accept())
  await page.locator('.asset-load-btn').filter({hasText:'个人十字'}).click()
  await page.locator('.dirty-dot').waitFor()
}

await withCluster(async ({sql, backup, restore, serve}) => {
  // Compare every row and JSONB value, including deleted records, UUIDs, versions and owners.
  const rows = db => ['sys_user', 'prj_project', 'prj_snapshot', 'prj_template', 'rpt_evaluation_report']
    .map(table => sql('SELECT jsonb_agg(t ORDER BY id) FROM ' + table + ' t', db))
  const same = (db, expected) => assert.ok(rows(db).every((value,i) => value === expected[i]), db + ' data changed')
  const old = (db, exercise) => serve(db, url => client(url, previous, exercise), {jarPath})
  sql(previousSql, 'postgres', true)
  console.log('PostgreSQL | PostGIS', sql("SELECT current_setting('server_version'), postgis_lib_version()"))
  assert.equal(sql('SELECT count(*) FROM sys_user'), '0')
  await old('postgres', prepare)

  backup('postgres', 'previous.dump')
  // Synthesize the documented V2.6 shape only inside this cluster, before any private templates exist.
  assert.equal(sql('SELECT count(*) FROM prj_template WHERE user_id IS NULL'), '36')
  assert.equal(sql('SELECT count(*) FROM prj_template'), '36')
  sql(`ALTER TABLE prj_template DROP COLUMN user_id;
       UPDATE prj_snapshot SET snapshot_data=jsonb_build_object(
         'topology', snapshot_data->'topologyData', 'rules', snapshot_data->'ruleData');`, 'postgres', true)
  const legacy = rows('postgres')
  backup('postgres', 'before.dump')
  sql(upgrade, 'postgres', true)
  assert.equal(sql('SELECT count(*) FROM prj_template WHERE user_id IS NULL'), '36')
  assert.equal(sql(`SELECT delete_rule FROM information_schema.referential_constraints
    WHERE constraint_schema='public' AND constraint_name='prj_template_user_id_fkey'`), 'RESTRICT')
  sql(upgradeCatalog)
  assert.equal(sql('SELECT count(*) FROM prj_template WHERE user_id IS NULL'), '62')
  // Before the first new save, check that migration left the old project and topology/rules intact.
  const migrated = rows('postgres')
  assert.equal(migrated[1], legacy[1])
  assert.equal(migrated[2], legacy[2])
  assert.equal(migrated[4], legacy[4])
  await serve('postgres', url => client(url, current, (page,get,login) => reopen(page,get,login,true)))
  assert.equal(rows('postgres')[4], legacy[4])
  privateId = sql(`INSERT INTO prj_template (name,category,snapshot_data,user_id)
    SELECT '个人十字','CUSTOM',snapshot_data - 'key',(SELECT id FROM sys_user WHERE username='q02_owner')
    FROM prj_template WHERE name='标准十字路口' RETURNING id`)
  assert.match(privateId, /^[0-9a-f-]{36}$/)
  console.log('Migrated legacy snapshot and saved v' + project.version)
  const upgraded = rows('postgres')
  sql(upgradeSections)
  same('postgres', upgraded)
  console.log('Repeated catalog upgrade preserved all five tables including private template and history')
  backup('postgres', 'after.dump')
  restore('after.dump', 'recovered')
  same('recovered', upgraded)
  await serve('recovered', url => client(url, current, reopen))
  restore('previous.dump','previous_release')
  await old('previous_release', async (page,get,login) => {
    await login('q02_owner')
    await page.locator('.project-card').filter({hasText:name}).click()
    await page.locator('.project-name').filter({hasText:name}).waitFor()
    assert.equal((await get('/projects/'+project.id)).version,2)
    assert.equal((await get('/templates')).length,9)
    await checkReport(page)
  })
  same('recovered', upgraded)
  console.log('Restore and previous release reopen OK')
  await serve('recovered', url => client(url, current, async (page, get, login) => {
    await reopen(page, get, login)
    const next = await save(page)
    assert.equal(next.version, project.version + 1)
    assert.equal((await get('/projects/' + project.id + '/snapshots')).total, 3)
    await page.getByTitle('退出编辑器').click()
    await page.locator('.logout-btn').click()
    await page.locator('.login-page').waitFor()
    await login('q02_other', true)
    assert.equal((await get('/templates')).length, 12)
    await get('/templates/' + privateId, 404)
    await get('/projects/' + project.id, 404)
    await get('/auth/me')
    const token = await page.evaluate(() => localStorage.getItem('urbanmicro_jwt'))
    await page.locator('.logout-btn').click()
    await page.locator('.login-page').waitFor()
    const res = await fetch(url + '/api/auth/me', {headers: {Authorization:'Bearer ' + token}})
    assert.ok([401,403].includes(res.status))
  }))
  restore('before.dump', 'reverted')
  same('reverted', legacy)
  assert.equal(sql("SELECT count(*) FROM information_schema.columns WHERE table_name='prj_template' AND column_name='user_id'", 'reverted'), '0')
  assert.equal(sql('SELECT version FROM prj_project', 'reverted'), '2')
  console.log('Private access denied, single-instance logout and V2.6 rollback OK')
})

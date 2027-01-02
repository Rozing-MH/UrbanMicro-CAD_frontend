// Local-only U80 end-to-end rehearsal. Serve a trusted release build from disk.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { extname, join, sep } from 'node:path'
import { chromium } from 'playwright'
import { rehearse } from '../../Backend/scripts/u80.mjs'
import { scene } from './project-checks.mjs'

const dist = realpathSync(process.env.U80_DIST)
const account = () => ({username:'u80_'+randomUUID().replaceAll('-',''), password:randomUUID()})
const owner = account(), guest = account()
const types = {'.js':'text/javascript','.css':'text/css','.html':'text/html','.wasm':'application/wasm'}
function client(url, token) {
  return async (path, body, status=200) => {
    const result = await fetch(url+'/api/'+path, {
      method:body ? 'POST' : 'GET', redirect:'error',
      headers:{'Content-Type':'application/json',...(token && {Authorization:'Bearer '+token})},
      body:JSON.stringify(body),
    })
    assert.equal(result.status,status)
    if (status !== 200) return result.body?.cancel()
    if (path.endsWith('download-pdf')) {
      const pdf = Buffer.from(await result.arrayBuffer())
      assert.equal(pdf.subarray(0,5).toString(),'%PDF-')
      return
    }
    return (await result.json()).data
  }
}

async function browserTest(url, token, run) {
  const browser = await chromium.launch({channel:process.env.BROWSER_CHANNEL || 'chrome'})
  try {
    const page = await browser.newPage({viewport:{width:1510,height:910},serviceWorkers:'block'})
    page.setDefaultTimeout(20000)
    const errors = []
    page.on('pageerror', e => errors.push(e.name))
    page.on('dialog', d => d.accept())
    await page.addInitScript(t => localStorage.setItem('urbanmicro_jwt',t),token)
    await page.route('**/*',async route => {
      const {origin,pathname} = new URL(route.request().url())
      if (origin !== url) return route.abort()
      if (pathname.startsWith('/api/')) return route.continue()
      const file = pathname.startsWith('/editor/') ? 'index.html' : pathname
      try {
        const path = realpathSync(join(dist,file))
        if (!path.startsWith(dist+sep)) return route.abort()
        await route.fulfill({path,contentType:types[extname(file)] || 'application/octet-stream',
          headers:{'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'}})
      } catch { await route.abort() }
    })
    const result = await run(page)
    assert.deepEqual(errors,[])
    console.log('Chrome',browser.version(),'OK')
    return result
  } finally { await browser.close() }
}

async function exercise(page,url,token,name,category,label,segments,step) {
  const api = client(url,token)
  step(name+' create')
  const {id} = await api('projects',{name})
  await page.goto(url+'/editor/'+id)
  await page.getByTitle('项目资源').click()
  step(name+' load')
  await page.getByLabel('样例分类').selectOption(category)
  await page.locator('.asset-load-btn').filter({hasText:label}).click()
  await page.locator('.dirty-dot').waitFor()
  step(name+' save')
  const pending = page.waitForResponse(r => r.request().method()==='PUT' && r.url().endsWith('/snapshot'))
  await page.getByTitle('保存项目 (Ctrl+S)').click()
  const result = await pending
  assert.equal(result.status(),200)
  const saved = (await result.json()).data
  assert.equal(saved.topologyData.segments.length,segments)
  assert.equal(saved.version,2)
  await page.locator('.dirty-dot').waitFor({state:'hidden'})
  const path = 'projects/'+id
  assert.deepEqual(scene(await api(path)),scene(saved))
  assert.deepEqual(scene(await api(path+'/snapshots/2')),scene(saved))
  step(name+' simulation')
  await page.reload()
  await page.locator('canvas').first().waitFor()
  await page.getByTitle('开始仿真',{exact:true}).click()
  await page.getByText(/^00:00:0[6-9]$/).first().waitFor()
  assert.ok(page.workers().some(w => w.url().includes('/simulation.worker-')))
  step(name+' PDF')
  await page.getByTitle('导出与归档').click()
  const panel = page.getByRole('dialog',{name:'评估导出与归档'})
  const report = page.waitForResponse(r => r.url().endsWith('/api/reports/export'))
  await panel.getByRole('button',{name:'导出 PDF 并归档'}).click()
  const pdf = await report
  assert.equal(pdf.status(),200)
  assert.equal((await pdf.body()).subarray(0,5).toString(),'%PDF-')
  await panel.locator('.entry').waitFor()
  const {records,total} = await api('reports?projectId='+id)
  assert.equal(total,1)
  const reportId = records[0].id
  await api('reports/'+reportId+'/download-pdf')
  console.log(name,segments,'segments, v2, Worker, PDF and download OK')
  return {id, saved, reportId, detail:await api('reports/'+reportId)}
}

async function seed(url,step) {
  step('source login')
  const auth = client(url)
  for (const user of [owner,guest]) await auth('auth/register',user)
  const {token} = await auth('auth/login',owner)
  const api = client(url,token)
  step('source template')
  const profile = await api('templates/cross-sections/bridge-4')
  const {id} = await api('templates',{name:'U80',profile:{...profile,id:randomUUID()}})
  const personal = await api('templates/'+id)
  step('source browser')
  const sample = await browserTest(url,token,page =>
    exercise(page,url,token,'U80-seed','BASIC_INTERSECTION','标准十字路口',4,step))
  return {...sample, personal}
}

async function checkCatalog(api,other,personalId) {
  const ids = async (get,query='') => (await get('templates'+query)).map(t=>t.id).sort()
  const shared = await ids(other)
  assert.equal(shared.length,12)
  assert.deepEqual(await ids(api),[...shared,personalId].sort())
  const custom = await ids(other,'?category=CUSTOM')
  assert.equal(custom.length,3)
  assert.deepEqual(await ids(api,'?category=CUSTOM'),[...custom,personalId].sort())
  for (const [category,count] of [['ROAD_SECTION',49],['SYSTEM_CONFIG',1]]) {
    const rows = await api('templates?category='+category)
    assert.equal(rows.length,count)
    assert.ok(rows.every(t=>t.category===category && !shared.includes(t.id)))
  }
}

async function verify(url,sql,sample,step) {
  step('target login')
  const auth = client(url)
  const {token} = await auth('auth/login',owner)
  const api = client(url,token)
  const other = client(url,(await auth('auth/login',guest)).token)
  const fresh = account()
  await auth('auth/register',fresh)
  const newcomer = client(url,(await auth('auth/login',fresh)).token)
  step('U81-B post-switch personal template')
  const profile = await newcomer('templates/cross-sections/bridge-4')
  const {id} = await newcomer('templates',{name:'U81',profile:{...profile,id:randomUUID()}})
  const personal = await newcomer('templates/'+id)
  await api('templates/'+id,undefined,404)
  const path = 'projects/'+sample.id
  const report = 'reports/'+sample.reportId
  const template = 'templates/'+sample.personal.id
  step('D124 modern categories and ownership')
  await checkCatalog(api,other,sample.personal.id)
  step('migrated content')
  assert.deepEqual(scene(await api(path)),scene(sample.saved))
  assert.deepEqual(scene(await api(path+'/snapshots/2')),scene(sample.saved))
  assert.deepEqual(await api(template),sample.personal)
  assert.deepEqual(await api(report),sample.detail)
  await api(report+'/download-pdf')
  step('isolation')
  for (const endpoint of [path,path+'/snapshots/2',template,'reports?projectId='+sample.id,
    report,report+'/download',report+'/download-pdf']) await other(endpoint,undefined,404)
  console.log('Migrated logins, history, personal template, report and 7 cross-account denials OK')

  // After full comparison, assign a temporary login only on the enriched target clone.
  // Never read an original username or password into the test runner.
  step('original history')
  const alias = account().username
  const original = sql(`SET search_path=urbanmicro,extensions;
    UPDATE sys_user SET username='${alias}', password_hash=(SELECT password_hash FROM sys_user WHERE username='${owner.username}')
    WHERE id=(SELECT user_id FROM prj_project WHERE version=2 AND id<>'${sample.id}');
    SELECT id FROM prj_project WHERE version=2 AND id<>'${sample.id}'`)
  assert.match(original,/^[a-f0-9-]{36}$/)
  const legacy = client(url,(await auth('auth/login',{username:alias,password:owner.password})).token)
  const current = await legacy('projects/'+original)
  const history = await legacy('projects/'+original+'/snapshots/2')
  assert.equal(history.version,2)
  assert.equal(history.topologyData.segments.length,69)
  assert.deepEqual(scene(history),scene(current))
  await other('projects/'+original+'/snapshots/2',undefined,404)
  console.log('Original v2 current and history under temporary clone credentials OK')
  step('target browser')
  const bridges = []
  await browserTest(url,token,async page => {
    for (const [name,label,n] of [['U80-bayi','南昌八一大桥',69],['U80-century','赣州新世纪大桥',39]]) {
      bridges.push(await exercise(page,url,token,name,'BRIDGE_INTERCHANGE',label,n,step))
    }
  })
  return {fresh,personal,bridges}
}

async function recover(url,sample,{fresh,personal,bridges},step) {
  step('U81-B recovered logins and catalog')
  const auth = client(url)
  const api = client(url,(await auth('auth/login',owner)).token)
  const other = client(url,(await auth('auth/login',fresh)).token)
  const shared = client(url,(await auth('auth/login',guest)).token)
  await checkCatalog(api,shared,sample.personal.id)
  await checkCatalog(other,shared,personal.id)
  assert.deepEqual(await api('templates/'+sample.personal.id),sample.personal)
  assert.deepEqual(await other('templates/'+personal.id),personal)
  await api('templates/'+personal.id,undefined,404)
  await other('templates/'+sample.personal.id,undefined,404)
  step('U81-B pre- and post-switch projects and reports')
  assert.equal(bridges.length,2)
  for (const {id,saved,reportId,detail} of [sample,...bridges]) {
    const path = 'projects/'+id
    const report = 'reports/'+reportId
    assert.deepEqual(scene(await api(path)),scene(saved))
    assert.deepEqual(scene(await api(path+'/snapshots/2')),scene(saved))
    assert.deepEqual(await api(report),detail)
    await api(report+'/download-pdf')
    for (const endpoint of [path,path+'/snapshots/2',report,report+'/download-pdf'])
      await other(endpoint,undefined,404)
  }
  console.log('U81-B recovered new login, 2 personal templates, 3 projects with v2 and PDFs, 14 denials OK')
}

await rehearse(process.argv[2],{seed,verify,recover})

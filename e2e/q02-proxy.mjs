import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright'
import { port, withCluster } from '../../Backend/scripts/p01.mjs'
import { init } from '../../Backend/scripts/schema.mjs'

const dist = realpathSync(process.env.Q02_CURRENT_DIST)
const redis = realpathSync(process.env.Q02_REDIS)
const nginx = realpathSync(process.env.Q02_NGINX)
const openssl = process.env.Q02_OPENSSL || 'openssl'
const password = randomUUID()
const name = 'Q02 反代十字'

async function service(cwd, command, args, ready, run) {
  // Redis 5 on Windows lowercases argv[0] in INFO. A backslash before a
  // lowercase u starts a Unicode escape in Spring's Java Properties parser.
  const argv0 = command === redis && process.platform === 'win32' ? command.replaceAll('\\','/') : command
  const child = spawn(command, args, { cwd, argv0, windowsHide:true, stdio:['ignore','pipe','pipe'] })
  let logs = '', error
  child.on('error', err => { error = err })
  for (const stream of [child.stdout,child.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-4096) })
  try {
    for (let i=0; i<100 && !error && child.exitCode === null; i++) {
      if (await ready(logs)) return await run()
      await sleep(100)
    }
    throw error || Error(command + ' did not start, exit=' + child.exitCode)
  } finally {
    if (child.pid && child.exitCode === null && !child.signalCode) {
      const exit = once(child,'exit')
      child.kill()
      await exit
    }
  }
}

async function proxy(cwd, shared, instances, run) {
  // Expose routing evidence only inside this disposable, loopback-only test.
  const config = `daemon off;
master_process off;
events {}
http {
  access_log off;
  client_body_temp_path temp/body;
  proxy_temp_path temp/proxy;
  fastcgi_temp_path temp/fastcgi;
  scgi_temp_path temp/scgi;
  uwsgi_temp_path temp/uwsgi;
  types { text/html html; application/javascript js mjs; text/css css; application/wasm wasm; model/gltf+json gltf; }
  upstream backend {
    ${instances.map(url => 'server ' + new URL(url).host + ';').join('\n    ')}
  }
  server {
    listen 127.0.0.1:${new URL(shared.origin).port} ssl;
    ssl_certificate cert.pem;
    ssl_certificate_key key.pem;
    add_header Cross-Origin-Opener-Policy same-origin always;
    add_header Cross-Origin-Embedder-Policy require-corp always;
    add_header X-Q02-Upstream $upstream_addr always;
    root www;
    client_max_body_size 3m;
    location /api/ {
      proxy_set_header Host $http_host;
      proxy_set_header X-Forwarded-Proto $scheme;
      proxy_pass http://backend;
    }
    location ~ ^/(actuator|api-docs|swagger-ui) { return 404; }
    location /assets/ { try_files $uri =404; }
    location /models/ { try_files $uri =404; }
    location / { try_files $uri $uri/ /index.html; }
  }
}`
  writeFileSync(join(cwd,'nginx.conf'),config)
  const args = ['-p','./','-c','nginx.conf']
  execFileSync(nginx,[...args,'-t'],{cwd,windowsHide:true})
  const cert = readFileSync(join(cwd,'cert.pem'))
  const key = new X509Certificate(cert).publicKey.export({format:'der', type:'spki'})
  const pin = createHash('sha256').update(key).digest('base64')
  const browser = await chromium.launch({channel:process.env.BROWSER_CHANNEL || 'chrome',
    args:['--ignore-certificate-errors-spki-list=' + pin]})
  try {
    const page = await browser.newPage({viewport:{width:1510,height:910}})
    page.setDefaultTimeout(15000)
    const errors = [], upstreams = new Set()
    page.on('pageerror', err => errors.push(err.message))
    page.on('response', r => {
      if (r.ok() && r.url().startsWith(shared.origin + '/api/')) upstreams.add(r.headers()['x-q02-upstream'])
    })
    await service(cwd,nginx,args,async () => {
      try { return (await page.goto(shared.origin + '/login',{timeout:2000})).ok() }
      catch { return false }
    },async () => {
      assert.equal(await page.evaluate(() => isSecureContext && crossOriginIsolated),true)
      for (const path of ['/actuator/health','/api-docs','/swagger-ui.html','/assets/missing.js','/models/missing.gltf']) {
        assert.equal(await page.evaluate(async p => (await fetch(p)).status,path),404)
      }
      assert.equal(await page.evaluate(async () => (await (await fetch('/models/pier.gltf')).json()).asset.version),'2.0')
      await run(page)
      assert.deepEqual(upstreams,new Set(instances.map(url => new URL(url).host)))
      assert.deepEqual(errors,[])
      console.log('Chrome',browser.version(),'HTTPS, SPA, isolation and both upstreams OK')
    })
  } finally {
    await browser.close()
  }
}

async function session(url, token, status) {
  const response = await fetch(url + '/api/auth/me',{headers:{Authorization:'Bearer ' + token}})
  assert.equal(response.status,status)
  await response.body.cancel()
}

async function exercise(cwd, shared) {
  await withCluster(async ({sql,serve,backup,restore}) => {
    sql(init,'postgres',true)
    console.log('PostgreSQL | PostGIS',sql("SELECT current_setting('server_version'),postgis_lib_version()"))
    assert.equal(sql('SELECT count(*) FROM sys_user'),'0')
    assert.equal(sql('SELECT count(*) FROM prj_template'),'62')
    const start = (db,run) => serve(db,run,{shared})
    let project, revoked, live
    await start('postgres', a => start('postgres', b => proxy(cwd,shared,[a,b],async page => {
      await page.locator('.tab').last().click()
      await page.locator('input[type=text]').fill('q02_proxy')
      await page.locator('input[type=password]').fill(password)
      await page.locator('.submit-btn').click()
      await page.getByText('+ 新建项目').click()
      await page.getByPlaceholder('例：东城区改造方案').fill(name)
      await page.getByRole('button',{name:'创建',exact:true}).click()
      const editor = page.locator('.project-name').filter({hasText:name})
      await editor.waitFor()
      await page.getByTitle('项目资源').click()
      await page.locator('.category-select').selectOption('BASIC_INTERSECTION')
      page.once('dialog', d => d.accept())
      await page.locator('.asset-load-btn').filter({hasText:'标准十字路口'}).click()
      await page.locator('.dirty-dot').waitFor()
      const saved = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/snapshot'))
      await page.getByTitle('保存项目 (Ctrl+S)').click()
      const response = await saved
      assert.equal(response.status(),200)
      project = (await response.json()).data
      assert.equal(project.version,2)
      assert.equal(project.topologyData.segments.length,4)
      await page.locator('.dirty-dot').waitFor({state:'hidden'})
      await page.reload()
      await editor.waitFor()
      await page.locator('canvas').first().waitFor()
      await page.getByTitle('开始仿真',{exact:true}).click()
      await page.getByText(/^00:00:0[6-9]$/).first().waitFor()
      assert.ok(page.workers().some(worker => worker.url().includes('/simulation.worker-')))
      await page.getByTitle('导出与归档').click()
      const panel = page.getByRole('dialog',{name:'评估导出与归档'})
      const report = page.waitForResponse(r => r.url().endsWith('/api/reports/export'))
      await panel.getByRole('button',{name:'导出 PDF 并归档'}).click()
      const pdf = await report
      assert.equal(pdf.status(),200)
      assert.equal((await pdf.body()).subarray(0,5).toString(),'%PDF-')
      await panel.locator('.entry').waitFor()
      assert.equal(sql('SELECT count(*) FROM rpt_evaluation_report'),'1')
      await panel.getByRole('button',{name:'关闭'}).click()
      await page.getByTitle('重置仿真',{exact:true}).click()
      console.log('Simulation Worker and archived PDF OK')
      revoked = await page.evaluate(() => localStorage.getItem('urbanmicro_jwt'))
      for (const url of [a,b]) await session(url,revoked,200)
      const second = await fetch(b + '/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({username:'q02_proxy',password})})
      assert.equal(second.status,200)
      live = (await second.json()).data.token
      assert.ok(live && live !== revoked)
      await page.getByTitle('退出编辑器').click()
      const logout = page.waitForResponse(r => r.url().endsWith('/api/auth/logout'))
      await page.locator('.logout-btn').click()
      assert.equal((await logout).status(),200)
      await page.locator('.login-page').waitFor()
      for (const url of [a,b]) {
        await session(url,revoked,401)
        await session(url,live,200)
      }
      console.log('Logout shared across both instances, independent session retained')
    })))
    backup('postgres','proxy.dump')
    restore('proxy.dump','recovered')
    for (const table of ['sys_user','prj_project','prj_snapshot','prj_template','rpt_evaluation_report']) {
      const rows = db => sql('SELECT jsonb_agg(t ORDER BY id) FROM ' + table + ' t',db)
      assert.ok(rows('postgres') === rows('recovered'),table + ' restore mismatch')
    }
    await start('recovered',async url => {
      await session(url,revoked,401)
      await session(url,live,200)
      const path = url + '/api/projects/' + project.id
      for (const endpoint of [path,path + '/snapshots/2']) {
        const response = await fetch(endpoint,{headers:{Authorization:'Bearer ' + live}})
        assert.equal(response.status,200)
        const data = (await response.json()).data
        assert.equal(data.version,project.version)
        assert.deepEqual(data.topologyData,project.topologyData)
        assert.deepEqual(data.ruleData,project.ruleData)
      }
      console.log('Restored five tables, v2 project and history, revocation survived app restart')
    })
  })
}

const cwd = mkdtempSync(join(realpathSync(tmpdir()),'q02-proxy-'))
try {
  mkdirSync(join(cwd,'logs'))
  mkdirSync(join(cwd,'temp'))
  cpSync(dist,join(cwd,'www'),{recursive:true})
  execFileSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout','key.pem','-out','cert.pem'],{cwd,windowsHide:true,stdio:'pipe'})
  const shared = {port:await port(),origin:'https://127.0.0.1:' + await port(),
    password:randomBytes(32).toString('hex'),jwt:randomBytes(48).toString('hex')}
  writeFileSync(join(cwd,'redis.conf'),`bind 127.0.0.1
port ${shared.port}
requirepass ${shared.password}
loglevel notice
save ""
`,{mode:0o600})
  await service(cwd,redis,['redis.conf'],logs => /Ready to accept connections/i.test(logs),() => exercise(cwd,shared))
} finally {
  await rm(cwd,{recursive:true,maxRetries:12,retryDelay:150})
  console.log('Q02 temporary proxy and Redis directory removed')
}

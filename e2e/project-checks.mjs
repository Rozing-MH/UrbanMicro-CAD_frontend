import assert from 'node:assert/strict'

export function scene({topologyData,ruleData}) {
  return {topologyData,ruleData}
}

export function projectChecks(page) {
  const key = k => page.keyboard.press(k)
  const click = async (x,y) => {
    const p = await page.evaluate(([x,y]) => point(x,y), [x,y])
    await page.mouse.move(...p)
    await page.mouse.click(...p)
  }
  const ready = n => page.waitForFunction(n => window.point && projectStore.currentProject && road.segments.size === n,n)
  const current = async () => scene(await page.evaluate(() => readScene()))
  const save = async () => {
    const expected = await current()
    const pending = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/snapshot'))
    await key('Control+s')
    const response = await pending
    assert.equal(response.status(),200)
    const {data} = await response.json()
    assert.deepEqual(scene(response.request().postDataJSON()), expected)
    assert.deepEqual(scene(data),expected)
    await page.locator('.dirty-dot').waitFor({state:'hidden'})
    console.log('Saved', data.version, ...['nodes','segments','lanes','halfEdges'].map(k => k + '=' + data.topologyData[k].length))
    return data
  }
  const api = async (path, method='GET', body, status=200) => {
    const response = await page.evaluate(async ({path,method,body}) => {
      const {default: client} = await import('/src/api/client.ts')
      const r = await client.request({url:'/projects'+path, method, data:body, validateStatus:()=>true})
      return {status:r.status, ...r.data}
    }, {path,method,body})
    assert.equal(response.status, status, method + ' ' + path)
    if (status === 200) assert.equal(response.code,200)
    return response.data
  }
  const history = async (path, first, second) => {
    const {records,total} = await api(path+'/snapshots')
    assert.equal(total,2)
    assert.deepEqual(records.map(r=>r.version),[second.version,first.version])
    for (const saved of [first,second]) {
      assert.equal(records.find(r => r.version === saved.version).projectId,saved.id)
      const old = await api(path+'/snapshots/'+saved.version)
      assert.equal(old.version,saved.version)
      assert.deepEqual(scene(old),scene(saved))
    }
    return records
  }
  return {key, click, ready, current, save, api, history}
}

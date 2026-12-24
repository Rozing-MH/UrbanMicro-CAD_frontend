import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { bridge10, reachable } from './g01-checks.mjs'
import { checkRenderedPaths } from './render-checks.mjs'
import { runProjectTest } from './project-browser.mjs'
import { projectChecks, scene } from './project-checks.mjs'

// Real HTTP / PostgreSQL. Draw the upper road first and connect endpoints after reload.
await runProjectTest(async (page, base) => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const {key, ready, current, save, history} = projectChecks(page)
  const click = async (x, y, z) => {
    const p = await page.evaluate(args => point(...args), [x, y, z])
    await page.mouse.move(...p)
    await page.mouse.click(...p)
  }
  const reopen = async saved => {
    await page.reload()
    await ready(saved.topologyData.segments.length)
    assert.deepEqual(await current(), scene(saved))
    await checkRenderedPaths(page)
  }
  await page.goto(base + 'login')
  await page.locator('.tab').last().click()
  await page.locator('input[type=text]').fill('g01_demo')
  await page.locator('input[type=email]').fill('g01@example.invalid')
  await page.locator('input[type=password]').fill(randomUUID())
  await page.locator('.submit-btn').click()
  await page.getByText('+ 新建项目').click()
  await page.getByPlaceholder('例：东城区改造方案').fill('G01 分层路网')
  await page.getByRole('button', {name: '创建', exact: true}).click()
  await ready(0)
  await page.getByText('默认双车道').click()
  await key('d')
  await key('q')
  await bridge10(key)
  await click(100, -45, 10)
  await click(100, 45, 10)
  await ready(1)
  await key('F1')
  await click(-110, 0, 0)
  await click(120, 0, 0)
  await ready(2)
  const first = await save()
  const {nodes, segments} = first.topologyData
  assert.equal(nodes.length, 4)
  assert.ok(nodes.every(n => n.connectedSegmentIds.length === 1))
  const bridge = segments.find(s => s.elevation.startZ === 10 && s.elevation.endZ === 10)
  const ground = segments.find(s => s.elevation.startZ === 0 && s.elevation.endZ === 0)
  const from = bridge.endNodeId, to = ground.endNodeId
  assert.equal(reachable(first.topologyData, from, to), false)
  await reopen(first)

  await key('d')
  await bridge10(key)
  await click(100, -45, 10)
  await key('F1')
  await click(-110, 0, 0)
  await ready(3)
  await key('Escape')
  const second = await save()
  const joined = second.topologyData
  assert.equal(joined.nodes.length, 4)
  const ramp = joined.segments.find(s => s.startNodeId === bridge.startNodeId && s.endNodeId === ground.startNodeId)
  assert.equal(ramp.elevation.startZ, 10)
  assert.equal(ramp.elevation.endZ, 0)
  await checkRenderedPaths(page)
  for (const [a, b] of [[from, to], [to, from]]) {
    assert.equal(reachable(joined, a, b), true)
    assert.equal(reachable(joined, a, b, ramp.id), false)
  }
  await reopen(second)
  await history('/' + first.id, first, second)
  assert.deepEqual(errors, [])
  console.log('G01 OK: isolated bridge, endpoint ramp, two snapshots and reloads')
})

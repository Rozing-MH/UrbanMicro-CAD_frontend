import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { runProjectTest } from './project-browser.mjs'
import { projectChecks } from './project-checks.mjs'

import { scenes as seed } from '../../Backend/scripts/schema.mjs'

async function register(page,base,name) {
  await page.goto(base+'login')
  await page.locator('.tab').last().click()
  assert.equal(await page.locator('input[type=email]').count(), 0)
  await page.locator('input[type=text]').fill(name)
  await page.locator('input[type=password]').fill(randomUUID())
  const registration = page.waitForRequest(r => r.url().endsWith('/auth/register'))
  await page.locator('.submit-btn').click()
  assert.deepEqual(Object.keys((await registration).postDataJSON()).sort(), ['password', 'username'])
  await page.getByText('+ 新建项目').waitFor()
}

export function runRuleTest(name, exercise) {
  return runProjectTest(async (page, base, sql) => {
    sql(seed)
    const errors = []
    page.on('pageerror', err => errors.push(err.message))
    page.on('dialog', dialog => dialog.accept())
    const checks = projectChecks(page)
    page.setDefaultTimeout(9000)
    await register(page,base,'rule_demo')
    await page.getByText('+ 新建项目').click()
    await page.getByPlaceholder('例：东城区改造方案').fill(name)
    await page.getByRole('button', {name: '创建', exact: true}).click()
    await checks.ready(0)
    await exercise(page,checks,errors,sql)
  })
}

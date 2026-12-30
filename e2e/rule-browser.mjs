import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runProjectTest } from './project-browser.mjs'
import { projectChecks } from './project-checks.mjs'

const design = readFileSync(new URL('../../Backend/docs/开发设计文档/数据库设计文档.md',import.meta.url),'utf8')
const seed = design.match(/-- 6\. 初始化数据([\s\S]*?)-- 建库脚本结束/)?.[1]
assert.ok(seed && !/INSERT\s+INTO\s+sys_user/i.test(seed))

async function register(page,base,name) {
  await page.goto(base+'login')
  await page.locator('.tab').last().click()
  await page.locator('input[type=text]').fill(name)
  await page.locator('input[type=email]').fill(name+'@example.invalid')
  await page.locator('input[type=password]').fill(randomUUID())
  await page.locator('.submit-btn').click()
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

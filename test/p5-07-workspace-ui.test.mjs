import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { request as httpRequest } from 'node:http'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import fsSync from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { createAccessServices } from '../server/access/index.mjs'
import { createLocalAccount } from '../server/local/accounts.mjs'
import { hashPassword } from '../server/local/setup.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { migrateDatabase } from '../server/storage/migrate.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'
import { normalizeAppearance } from '../shared/appearance.mjs'

const projectDirectory = path.resolve(import.meta.dirname, '..')
const execFileAsync = promisify(execFile)
const dayMs = 24 * 60 * 60 * 1000
const adminAccount = { username: 'p507-ui-admin', password: 'p507-ui-admin-password' }
const memberAccount = { username: 'p507-ui-member', password: 'p507-ui-member-password' }
const npmRoot = process.env.VISUAL_QA_NPM_ROOT
  ? path.resolve(process.env.VISUAL_QA_NPM_ROOT)
  : path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'npm', 'node_modules')
const globalRequire = createRequire(path.join(npmRoot, 'p5-07-workspace-ui-runner.cjs'))
let chromium
let AxeBuilder
let playwrightLoadError
try {
  ;({ chromium } = globalRequire('playwright'))
  AxeBuilder = globalRequire('@axe-core/playwright').default
} catch (error) {
  playwrightLoadError = error
}

const chromePath = [
  process.env.PLAYWRIGHT_CHROME_EXECUTABLE,
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
].find(candidate => candidate && fsSync.existsSync(candidate))

function skipReason() {
  if (process.env.MESSAGE_WORKBENCH_CHROME_E2E !== '1') return '设 MESSAGE_WORKBENCH_CHROME_E2E=1 后运行隔离正式页面验收'
  if (process.platform !== 'win32') return '此隔离 npm start 浏览器验收验证 Windows 本机工作台'
  if (playwrightLoadError) return `Playwright 未安装或不可读：${playwrightLoadError.message}`
  if (!chromePath) return '未找到可执行的 Google Chrome'
  return false
}

function reservePortNumber() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(error => error ? reject(error) : resolve(address.port))
    })
  })
}

function spawnNpm(command, dataDirectory, port) {
  const child = spawn('cmd.exe', ['/d', '/s', '/c', command], {
    cwd: projectDirectory,
    env: {
      ...process.env,
      MESSAGE_WORKBENCH_DATA_DIR: dataDirectory,
      MESSAGE_WORKBENCH_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.outputText = ''
  child.outputWaiters = new Set()
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  const onData = chunk => {
    child.outputText += chunk
    for (const waiter of child.outputWaiters) waiter.check()
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  return child
}

function waitForOutput(child, pattern, timeoutMs = 30_000) {
  if (pattern.test(child.outputText)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout)
      child.outputWaiters.delete(waiter)
      child.off('exit', onExit)
    }
    const onExit = (code, signal) => {
      cleanup()
      reject(new Error(`隔离工作台提前退出，code=${code}, signal=${signal}。${child.outputText.slice(-1200)}`))
    }
    const waiter = {
      check() {
        if (pattern.test(child.outputText)) {
          cleanup()
          resolve()
        }
      },
    }
    const timeout = setTimeout(() => {
      cleanup()
      reject(new Error(`等待隔离工作台就绪超时。${child.outputText.slice(-1200)}`))
    }, timeoutMs)
    child.outputWaiters.add(waiter)
    child.once('exit', onExit)
  })
}

async function waitForExit(child, timeoutMs = 15_000) {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('隔离子进程退出超时')), timeoutMs)
    child.once('exit', () => {
      clearTimeout(timeout)
      resolve()
    })
  })
}

async function stopOwnedProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
    windowsHide: true,
    timeout: 10_000,
  }).catch(error => {
    if (child.exitCode === null && child.signalCode === null) throw error
  })
  await waitForExit(child)
}

function requestJson(baseUrl, route, { method = 'GET', body, cookie, csrf, origin = baseUrl, idempotencyKey } = {}) {
  const target = new URL(route, baseUrl)
  const headers = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (cookie) headers.Cookie = cookie
  if (csrf) headers['X-Workbench-CSRF'] = csrf
  if (origin !== null) headers.Origin = origin
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method,
      headers,
    }, response => {
      response.setEncoding('utf8')
      let text = ''
      response.on('data', chunk => { text += chunk })
      response.on('end', () => {
        let value = null
        try { value = text ? JSON.parse(text) : null } catch (error) {
          reject(new Error(`工作台响应不是 JSON：${text}`, { cause: error }))
          return
        }
        resolve({ status: response.statusCode, headers: response.headers, body: value, text })
      })
    })
    request.setTimeout(8_000, () => request.destroy(new Error(`隔离 API 请求超时：${method} ${route}`)))
    request.once('error', reject)
    if (body !== undefined) request.write(JSON.stringify(body))
    request.end()
  })
}

async function waitForReady(baseUrl) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      const result = await requestJson(baseUrl, '/api/v1/health')
      assert.equal(result.status, 200, result.text)
      assert.deepEqual(result.body, { state: 'ready' })
      return
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') throw error
      await new Promise(resolve => setTimeout(resolve, 120))
    }
  }
  throw new Error('等待隔离工作台健康检查超时')
}

function addExpiringTodo(access, database, userId, workspaceId, title, { share = false } = {}) {
  const receipt = access.messages.submit(userId, workspaceId, randomUUID(), { text: `${title} 原文样本` })
  const item = access.items.review(userId, workspaceId, receipt.messageId, randomUUID(), {
    decision: 'manual',
    expectedVersion: 1,
    item: { kind: 'todo', title, action: '核对临期数据并确认范围', assignee: null, dueAt: null },
  }).view
  if (share) {
    const detail = access.messages.get(userId, workspaceId, receipt.messageId)
    access.messages.changeVisibility(userId, workspaceId, receipt.messageId, {
      expectedVersion: detail.version,
      visibility: 'workspace',
    })
  }
  const raw = database.prepare('SELECT raw_id FROM messages WHERE id = ?').get(receipt.messageId)
  assert.ok(raw?.raw_id, `合成事项 ${title} 有关联原文`)
  // Keep the open item active while placing its maximum retention expiry inside the 14-day warning window.
  database.prepare('UPDATE raw_messages SET received_at = ? WHERE id = ?')
    .run(Date.now() - 358 * dayMs, raw.raw_id)
  return { messageId: receipt.messageId, itemId: item.id, title }
}

async function createFixture(directory) {
  const database = openSQLite(path.join(directory, 'workbench.sqlite'))
  try {
    await migrateDatabase(database, { backupsDir: path.join(directory, 'backups') })
    const admin = initializeInstance(database, {
      username: adminAccount.username,
      passwordHash: hashPassword(adminAccount.password),
      workspaceName: 'P5-07 正式验收工作区',
    })
    const member = createLocalAccount(database, {
      username: memberAccount.username,
      passwordHash: hashPassword(memberAccount.password),
    })
    const access = createAccessServices(database)
    const otherWorkspace = access.workspaces.create(admin.userId, randomUUID(), {
      name: 'P5-07 隔离工作区',
    }).view
    access.workspaces.putMember(admin.userId, admin.workspaceId, member.userId, {
      expectedVersion: null,
      role: 'member',
      status: 'active',
      permissions: [],
    })
    const first = addExpiringTodo(access, database, member.userId, admin.workspaceId, '临期验收事项甲', { share: true })
    const second = addExpiringTodo(access, database, admin.userId, admin.workspaceId, '临期验收事项乙')
    const other = addExpiringTodo(access, database, admin.userId, otherWorkspace.id, '隔离工作区保留事项')
    return {
      adminUserId: admin.userId,
      adminWorkspaceId: admin.workspaceId,
      adminWorkspaceName: 'P5-07 正式验收工作区',
      otherWorkspaceId: otherWorkspace.id,
      otherWorkspaceName: otherWorkspace.name,
      sampleIds: { first: first.messageId, second: second.messageId, other: other.messageId },
      sampleTitles: { first: first.title, second: second.title, other: other.title },
    }
  } finally {
    database.close()
  }
}

async function login(page, baseUrl, account) {
  await page.goto(baseUrl, { waitUntil: 'networkidle' })
  await page.locator('#login-username').fill(account.username)
  await page.locator('#login-password').fill(account.password)
  await page.locator('.auth-submit').click()
  await page.locator('.workspace-menu-trigger').waitFor({ state: 'visible', timeout: 15_000 })
}

async function selectWorkspace(page, workspaceName) {
  const currentName = (await page.locator('.workspace-menu-name').innerText()).trim()
  if (currentName === workspaceName) return
  await page.locator('.workspace-menu-trigger').click()
  await page.locator('#workspace-options:not([hidden])').waitFor({ state: 'visible' })
  const selected = await page.locator('#workspace-options li button').evaluateAll((buttons, expectedName) => {
    const option = buttons.find(button => button.querySelector(':scope > span')?.textContent.trim() === expectedName)
    if (!option) return false
    option.click()
    return true
  }, workspaceName)
  assert.equal(selected, true, `工作区菜单包含目标工作区 ${workspaceName}`)
  await page.waitForFunction(expectedName => document.querySelector('.workspace-menu-name')?.textContent.trim() === expectedName,
    workspaceName)
}

async function openSettings(page) {
  const workspaceTab = page.getByRole('button', { name: '工作区设置', exact: true })
  if (await workspaceTab.count() === 0) {
    await page.locator('#navigation [data-page="workspace"]').click()
  } else if (await workspaceTab.getAttribute('aria-current') !== 'page') {
    await workspaceTab.click()
  }
  await page.getByRole('heading', { level: 1, name: '设置', exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
  await page.getByRole('heading', { level: 2, name: '工作区设置', exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
  await page.locator('#upcoming-summary').waitFor({ state: 'visible', timeout: 10_000 })
}

async function captureLayout(page, viewportName, screenshotDirectory) {
  const metrics = await page.evaluate(() => {
    const bounds = selector => {
      const element = document.querySelector(selector)
      if (!element) return null
      const rect = element.getBoundingClientRect()
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, right: rect.right, bottom: rect.bottom }
    }
    return {
      viewport: { width: innerWidth, height: innerHeight },
      documentWidth: document.documentElement.scrollWidth,
      heading: bounds('#interface-page-title'),
      dataTitle: bounds('#data-title'),
      upcoming: bounds('#upcoming-summary'),
      retention: bounds('#retention-default'),
      export: bounds('#export-actions'),
      timezone: bounds('#live-workspace-time-zone'),
      danger: bounds('#danger-section'),
      count: document.querySelector('#upcoming-summary')?.parentElement?.querySelector('span')?.textContent?.trim() || '',
      section: document.querySelector('#data-section')?.textContent?.replace(/\s+/gu, ' ').trim() || '',
    }
  })
  assert.ok(metrics.upcoming, `${viewportName} 有临期摘要`)
  assert.ok(metrics.retention, `${viewportName} 有默认留存设置`)
  assert.ok(metrics.heading && metrics.dataTitle && metrics.export && metrics.timezone && metrics.danger,
    `${viewportName} 有页面标题、导出、时区和危险操作区`)
  assert.ok(metrics.heading.y < metrics.dataTitle.y && metrics.dataTitle.y < metrics.upcoming.y,
    `${viewportName} 页面标题和数据标题在临期摘要之前`)
  assert.ok(metrics.upcoming.y < metrics.retention.y, `${viewportName} 临期摘要位于默认留存之前`)
  assert.ok(metrics.retention.y < metrics.export.y && metrics.export.y < metrics.timezone.y
    && metrics.timezone.y < metrics.danger.y, `${viewportName} 导出、时区和危险操作保持确认版顺序`)
  assert.ok(metrics.upcoming.bottom <= metrics.viewport.height, `${viewportName} 临期摘要位于首屏可视区域`)
  assert.ok(metrics.documentWidth <= metrics.viewport.width + 1, `${viewportName} 无横向溢出`)
  assert.match(metrics.section, /工作区数据/u)
  assert.match(metrics.section, /导出记录/u)
  if (screenshotDirectory) {
    await mkdir(screenshotDirectory, { recursive: true })
    await page.screenshot({
      path: path.join(screenshotDirectory, `${viewportName}.png`),
      fullPage: false,
      animations: 'disabled',
    })
  }
  return metrics
}

async function checkAccessibility(page, stateName) {
  if (!AxeBuilder) return { skipped: true, reason: 'axe-core/playwright not installed' }
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'])
    .analyze()
  assert.deepEqual(result.violations.map(item => ({ id: item.id, targets: item.nodes.map(node => node.target) })), [],
    `${stateName} 有 WCAG A/AA 自动检查问题`)
  return { violations: result.violations.length, passedRules: result.passes.length, incompleteRules: result.incomplete.length }
}

test('P5-07 正式工作区设置：B 层级、成员权限、时区、真实导出与清除', {
  timeout: 180_000,
  skip: skipReason(),
}, async t => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-p5-07-ui-'))
  const port = await reservePortNumber()
  const baseUrl = `http://127.0.0.1:${port}`
  const fixture = await createFixture(dataDirectory)
  let child
  let browser
  const contexts = new Set()
  const screenshotDirectory = process.env.P5_07_UI_SCREENSHOTS_DIR
    ? path.resolve(process.env.P5_07_UI_SCREENSHOTS_DIR)
    : process.env.MESSAGE_WORKBENCH_P507_EVIDENCE_DIR
      ? path.resolve(process.env.MESSAGE_WORKBENCH_P507_EVIDENCE_DIR)
      : null

  t.after(async () => {
    for (const context of contexts) await context.close().catch(() => {})
    await browser?.close().catch(() => {})
    await stopOwnedProcessTree(child).catch(() => {})
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })

  child = spawnNpm('npm start', dataDirectory, port)
  await waitForOutput(child, /工作台就绪/u)
  await waitForReady(baseUrl)

  browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--disable-gpu', '--no-first-run', '--no-default-browser-check'],
  })
  const adminContext = await browser.newContext({ viewport: { width: 1365, height: 900 }, acceptDownloads: true })
  contexts.add(adminContext)
  const page = await adminContext.newPage()
  await login(page, baseUrl, adminAccount)
  await selectWorkspace(page, fixture.adminWorkspaceName)
  await openSettings(page)

  const desktop = await captureLayout(page, 'desktop-1365x900', screenshotDirectory)
  const desktopAxe = await checkAccessibility(page, '管理员桌面 1365×900')
  assert.match(await page.locator('#upcoming-summary').innerText(), /2\s*项临期事项/u)
  assert.match(desktop.count, /未来\s*14\s*天/u)
  const details = page.locator('#upcoming-disclosure')
  assert.equal(await details.evaluate(element => element.open), false, '临期内容默认收起')
  await page.locator('#upcoming-summary').click()
  for (const title of [fixture.sampleTitles.first, fixture.sampleTitles.second]) {
    await page.locator('#upcoming-items').getByText(title, { exact: true }).waitFor({ state: 'visible' })
  }
  await page.locator('#upcoming-summary').click()

  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForFunction(() => innerWidth === 390 && innerHeight === 844)
  const mobile = await captureLayout(page, 'mobile-390x844', screenshotDirectory)
  assert.ok(mobile.upcoming.width <= 390, '窄屏临期摘要不超过视口宽度')
  const mobileAxe = await checkAccessibility(page, '管理员窄屏 390×844')

  // The dirty-only controls stay hidden until a change. A second browser session
  // introduces a real version conflict so the form must retain and retry its draft.
  await page.setViewportSize({ width: 1365, height: 900 })
  await page.waitForFunction(() => innerWidth === 1365 && innerHeight === 900)
  const timezone = page.locator('#live-workspace-time-zone')
  assert.equal(await timezone.getAttribute('data-value'), 'Asia/Shanghai')
  await timezone.click()
  const zoneOptions = page.getByRole('listbox')
  const zoneOptionText = await zoneOptions.innerText()
  assert.match(zoneOptionText, /Asia\/Tokyo/u)
  assert.match(zoneOptionText, /America\/Los_Angeles/u)
  assert.match(zoneOptionText, /UTC/u)
  await timezone.press('Escape')
  assert.equal(await timezone.getAttribute('aria-expanded'), 'false', 'Escape 关闭时区选项')
  const zoneActions = page.locator('#timezone-edit-actions')
  assert.equal(await zoneActions.isVisible(), false, '无时区改动时隐藏保存和取消')
  await timezone.click()
  await page.getByRole('listbox').getByRole('option', { name: /协调世界时.*UTC/u }).click()
  assert.equal(await zoneActions.isVisible(), true, '修改后出现时区保存操作')
  await page.locator('#timezone-cancel').click()
  assert.equal(await timezone.getAttribute('data-value'), 'Asia/Shanghai', '取消恢复已保存时区')
  assert.equal(await zoneActions.isVisible(), false)

  const secondAdminContext = await browser.newContext({ viewport: { width: 1365, height: 900 } })
  contexts.add(secondAdminContext)
  const secondAdminPage = await secondAdminContext.newPage()
  await login(secondAdminPage, baseUrl, adminAccount)
  const sessionResponse = await secondAdminPage.evaluate(async () => {
    const response = await fetch('/api/v1/session', { credentials: 'same-origin', cache: 'no-store' })
    return response.json()
  })
  const workspaceResponse = await secondAdminPage.evaluate(async id => {
    const response = await fetch(`/api/v1/workspaces/${encodeURIComponent(id)}`, { credentials: 'same-origin' })
    return response.json()
  }, fixture.adminWorkspaceId)
  const remoteSave = await secondAdminPage.evaluate(async ({ id, version, csrf }) => {
    const response = await fetch(`/api/v1/workspaces/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Workbench-CSRF': csrf },
      body: JSON.stringify({ expectedVersion: version, timeZone: 'UTC' }),
    })
    return { status: response.status, body: await response.json() }
  }, { id: fixture.adminWorkspaceId, version: workspaceResponse.version, csrf: sessionResponse.csrfToken })
  assert.equal(remoteSave.status, 200, JSON.stringify(remoteSave.body))
  await secondAdminContext.close()
  contexts.delete(secondAdminContext)

  await timezone.click()
  await page.getByRole('listbox').getByRole('option', { name: /东京.*Asia\/Tokyo/u }).click()
  await page.locator('#timezone-save').click()
  await page.locator('#timezone-status').filter({ hasText: /更新|冲突|当前版本/u })
    .waitFor({ state: 'visible', timeout: 8_000 })
  assert.equal(await timezone.getAttribute('data-value'), 'Asia/Tokyo', '版本冲突后保留时区草稿')
  assert.equal(await zoneActions.isVisible(), true, '版本冲突后可继续保存')
  await page.locator('#timezone-save').click()
  await page.waitForFunction(() => document.querySelector('#live-workspace-time-zone')?.getAttribute('data-value') === 'Asia/Tokyo'
    && !document.querySelector('#timezone-edit-actions')?.getClientRects().length, null, { timeout: 10_000 })
  await page.reload({ waitUntil: 'networkidle' })
  await openSettings(page)
  assert.equal(await page.locator('#live-workspace-time-zone').getAttribute('data-value'), 'Asia/Tokyo', '时区在重新读取后仍已保存')

  // A regular member can inspect the retention panel but cannot export, clear or change the zone.
  const memberContext = await browser.newContext({ viewport: { width: 1365, height: 900 } })
  contexts.add(memberContext)
  const memberPage = await memberContext.newPage()
  await login(memberPage, baseUrl, memberAccount)
  await openSettings(memberPage)
  assert.match(await memberPage.locator('#upcoming-summary').innerText(), /临期/u)
  assert.equal(await memberPage.getByRole('button', { name: '导出可查看记录' }).count(), 0)
  assert.equal(await memberPage.getByRole('button', { name: '清除工作区数据' }).count(), 0)
  assert.equal(await memberPage.locator('#live-workspace-time-zone').isDisabled(), true)
  const memberAxe = await checkAccessibility(memberPage, '成员只读设置 1365×900')

  // Wrong password stays in the real dialog. The successful retry creates an
  // actual server export and Playwright reads the attachment downloaded by Chrome.
  await page.getByRole('button', { name: '导出可查看记录' }).click()
  await page.locator('#confirmation-password').waitFor({ state: 'visible' })
  await page.locator('#confirmation-password').fill('p507-ui-wrong-password')
  await page.getByRole('button', { name: '验证并生成' }).click()
  await page.locator('#workspace-data-dialog-feedback').filter({ hasText: /口令|验证/u }).waitFor({ state: 'visible', timeout: 8_000 })

  const exportEndpoint = `${baseUrl}/api/v1/workspaces/${encodeURIComponent(fixture.adminWorkspaceId)}/data-exports`
  let firstExport
  await page.route(exportEndpoint, async route => {
    try {
      const response = await route.fetch()
      firstExport = {
        status: response.status(),
        operation: await response.json(),
        key: route.request().headers()['idempotency-key'],
      }
    } finally {
      await route.abort('failed')
    }
  }, { times: 1 })

  await page.locator('#confirmation-password').fill(adminAccount.password)
  await page.getByRole('button', { name: '验证并生成' }).click()
  const exportDialog = page.getByRole('dialog')
  await exportDialog.getByText(/提交结果尚未确认/u).waitFor({ state: 'visible', timeout: 10_000 })
  assert.equal(firstExport?.status, 202, '服务端收到原始导出请求')
  assert.ok(firstExport.operation.id && firstExport.key)
  const replayResponse = page.waitForResponse(response => response.url() === exportEndpoint
    && response.request().method() === 'POST')
  await exportDialog.getByRole('button', { name: '重试确认提交' }).click()
  const replay = await replayResponse
  assert.equal(replay.status(), 200, '丢失回执后重试返回已有操作')
  assert.equal((await replay.json()).id, firstExport.operation.id)
  assert.equal(replay.request().headers()['idempotency-key'], firstExport.key)
  await exportDialog.getByRole('button', { name: '下载 JSON' }).waitFor({ state: 'visible', timeout: 15_000 })
  const downloadPromise = page.waitForEvent('download', { timeout: 12_000 })
  await exportDialog.getByRole('button', { name: '下载 JSON' }).click()
  const download = await downloadPromise
  assert.match(download.suggestedFilename(), /message-workbench-export\.json/u)
  const downloadedPath = await download.path()
  assert.ok(downloadedPath, 'Chrome 返回实际下载文件')
  const exportJson = JSON.parse(await readFile(downloadedPath, 'utf8'))
  assert.equal(exportJson.workspace.id, fixture.adminWorkspaceId)
  assert.ok(exportJson.records.some(record => record.text?.includes(fixture.sampleTitles.first)))
  assert.ok(exportJson.records.some(record => record.item?.title === fixture.sampleTitles.second))
  assert.ok(!exportJson.records.some(record => record.text?.includes(fixture.sampleTitles.other)))
  await page.getByRole('dialog').getByRole('button', { name: '稍后领取' }).click()

  await page.reload({ waitUntil: 'networkidle' })
  await openSettings(page)
  await page.getByRole('button', { name: '查看导出进度' }).click()
  await exportDialog.getByRole('heading', { name: '导出已生成' }).waitFor({ state: 'visible', timeout: 10_000 })
  await exportDialog.getByRole('button', { name: '稍后领取' }).click()

  // A real source update invalidates the staged file; the next download request is rejected.
  const invalidation = await memberPage.evaluate(async ({ workspaceId, messageId }) => {
    const session = await (await fetch('/api/v1/session', { credentials: 'same-origin', cache: 'no-store' })).json()
    const detailResponse = await fetch(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/messages/${encodeURIComponent(messageId)}`, {
      credentials: 'same-origin', cache: 'no-store',
    })
    const detail = await detailResponse.json()
    const response = await fetch(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/messages/${encodeURIComponent(messageId)}/visibility`, {
      method: 'PATCH', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Workbench-CSRF': session.csrfToken },
      body: JSON.stringify({ expectedVersion: detail.version, visibility: 'private' }),
    })
    return { status: response.status, body: await response.json() }
  }, { workspaceId: fixture.adminWorkspaceId, messageId: fixture.sampleIds.first })
  assert.equal(invalidation.status, 200, JSON.stringify(invalidation.body))
  const staleDownloadResponse = page.waitForResponse(response =>
    response.request().method() === 'GET' && new URL(response.url()).pathname.endsWith('/download'), { timeout: 10_000 })
  await page.locator('#export-status').getByRole('button', { name: '下载 JSON' }).click()
  const staleDownload = await staleDownloadResponse
  let warningVisible = true
  try {
    await page.locator('#export-status').getByText(/失效|重新认证/u).waitFor({ state: 'visible', timeout: 2_000 })
  } catch {
    warningVisible = false
  }
  const exportStatusText = await page.locator('#export-status').innerText()
  assert.equal(staleDownload.status(), 404,
    `变更来源后下载应失效。actual status=${staleDownload.status()}，status text=${exportStatusText}`)
  assert.ok(warningVisible,
    `页面应提示下载失效。download status=${staleDownload.status()}，status text=${exportStatusText}`)
  await memberContext.close()
  contexts.delete(memberContext)

  // Exact workspace-name confirmation is enforced by the server and the error
  // leaves the actual fixture intact. Then clear the workspace and inspect its audit result.
  await page.locator('#upcoming-summary').click()
  await page.getByRole('button', { name: '清除工作区数据' }).click()
  await page.locator('#confirm-workspace-name').fill('P5-07 正式验收工作区 ')
  await page.locator('#confirmation-password').fill(adminAccount.password)
  await page.getByRole('button', { name: '确认清除' }).click()
  await page.locator('#workspace-data-dialog-feedback').filter({ hasText: /名称|一致/u }).waitFor({ state: 'visible', timeout: 8_000 })
  assert.match(await page.locator('#upcoming-items').innerText(), /临期验收事项/u, '错名不清除临期事项')

  await page.locator('#confirm-workspace-name').fill(fixture.adminWorkspaceName)
  const purgeCreatedResponse = page.waitForResponse(response => {
    const url = new URL(response.url())
    return response.request().method() === 'POST'
      && /^\/api\/v1\/workspaces\/[^/]+\/data-purges$/u.test(url.pathname)
  }, { timeout: 15_000 })
  await page.getByRole('button', { name: '确认清除' }).click()
  const createdResponse = await purgeCreatedResponse
  assert.equal(createdResponse.status(), 202)
  const created = await createdResponse.json()
  const operationDeadline = Date.now() + 25_000
  let operation
  do {
    operation = await page.evaluate(async ({ workspaceId, operationId }) => {
      const response = await fetch(`/api/v1/workspaces/${encodeURIComponent(workspaceId)}/operations/${encodeURIComponent(operationId)}`, {
        credentials: 'same-origin', cache: 'no-store',
      })
      return response.ok ? response.json() : null
    }, { workspaceId: fixture.adminWorkspaceId, operationId: created.id })
    if (operation?.state === 'succeeded') break
    await new Promise(resolve => setTimeout(resolve, 250))
  } while (Date.now() < operationDeadline)
  assert.ok(operation, '清除操作状态可查询')
  assert.equal(operation.type, 'data_purge')
  assert.equal(operation.state, 'succeeded')
  assert.equal(operation.result.counts.rawMessages, 2)
  assert.equal(operation.result.counts.items, 2)
  assert.ok(Number.isSafeInteger(operation.result.auditId))
  await page.getByRole('heading', { name: '清除完成' }).waitFor({ state: 'visible', timeout: 20_000 })
  const purgeDialogText = await page.getByRole('dialog').innerText()
  assert.match(purgeDialogText, /清除完成/u)
  assert.match(purgeDialogText, /审计|编号/u)
  assert.match(purgeDialogText, /2\s*条原文/u)
  await page.getByRole('button', { name: '返回工作区设置' }).click()
  const purgeStatusText = await page.locator('#purge-status').innerText()
  assert.match(purgeStatusText, /业务数据/u)
  assert.ok(purgeStatusText.includes(String(operation.result.auditId)), '页面显示真实清除审计编号')
  await page.waitForFunction(() => {
    const summary = document.querySelector('#upcoming-summary')?.textContent || ''
    return /暂无|0\s*项/u.test(summary)
  }, null, { timeout: 10_000 })

  await selectWorkspace(page, fixture.otherWorkspaceName)
  await page.locator('#upcoming-summary').click()
  await page.locator('#upcoming-items').getByText(fixture.sampleTitles.other, { exact: true })
    .waitFor({ state: 'visible', timeout: 10_000 })
  assert.equal((await page.locator('.workspace-menu-name').innerText()).trim(), fixture.otherWorkspaceName)
  assert.match(await page.locator('#workspace-data-name').innerText(), /隔离工作区/u)

  console.log('P5-07 formal UI evidence:', JSON.stringify({
    desktop: {
      viewport: desktop.viewport,
      heading: desktop.heading,
      dataTitle: desktop.dataTitle,
      upcoming: desktop.upcoming,
      retention: desktop.retention,
      export: desktop.export,
      timezone: desktop.timezone,
      danger: desktop.danger,
      overflowPixels: desktop.documentWidth - desktop.viewport.width,
    },
    mobile: {
      viewport: mobile.viewport,
      heading: mobile.heading,
      dataTitle: mobile.dataTitle,
      upcoming: mobile.upcoming,
      retention: mobile.retention,
      export: mobile.export,
      timezone: mobile.timezone,
      danger: mobile.danger,
      overflowPixels: mobile.documentWidth - mobile.viewport.width,
    },
    axe: { desktop: desktopAxe, mobile: mobileAxe, member: memberAxe },
    screenshots: screenshotDirectory,
  }))
})

test('外观和工作区偏好从旧浏览器导入 SQLite，并在服务重启和新浏览器上下文中恢复', {
  timeout: 120_000,
  skip: skipReason(),
}, async t => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-account-preferences-ui-'))
  const port = await reservePortNumber()
  const baseUrl = `http://127.0.0.1:${port}`
  const fixture = await createFixture(dataDirectory)
  const legacyAppearance = normalizeAppearance({
    preset: 'aero',
    parameters: { aero: { primary: '#b5744b', count: 950, placement: 'left', animated: true, interactive: false } },
  })
  let child
  let browser
  const contexts = new Set()

  t.after(async () => {
    for (const context of contexts) await context.close().catch(() => {})
    await browser?.close().catch(() => {})
    await stopOwnedProcessTree(child).catch(() => {})
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })

  child = spawnNpm('npm start', dataDirectory, port)
  await waitForOutput(child, /工作台就绪/u)
  await waitForReady(baseUrl)
  browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--disable-gpu', '--no-first-run', '--no-default-browser-check'],
  })
  const legacyContext = await browser.newContext({ viewport: { width: 1365, height: 900 }, reducedMotion: 'reduce' })
  contexts.add(legacyContext)
  await legacyContext.addInitScript(({ userId, workspaceId, appearance }) => {
    localStorage.setItem('message-workbench.workspace', workspaceId)
    localStorage.setItem(`message-workbench.appearance.v1.${encodeURIComponent(userId)}`, JSON.stringify(appearance))
  }, {
    userId: fixture.adminUserId,
    workspaceId: fixture.adminWorkspaceId,
    appearance: legacyAppearance,
  })

  const legacyPage = await legacyContext.newPage()
  await login(legacyPage, baseUrl, adminAccount)
  const initialPreferences = await legacyPage.evaluate(async () => {
    const response = await fetch('/api/v1/account/preferences', { credentials: 'same-origin', cache: 'no-store' })
    return { status: response.status, body: await response.json() }
  })
  assert.equal(initialPreferences.status, 200, JSON.stringify(initialPreferences.body))
  assert.deepEqual(initialPreferences.body, { appearance: legacyAppearance, workspaceId: fixture.adminWorkspaceId },
    '首次登录把本浏览器尚存的旧偏好仅导入 SQLite')

  await openSettings(legacyPage)
  await legacyPage.getByRole('button', { name: '外观设置', exact: true }).click()
  await legacyPage.getByRole('heading', { level: 2, name: '外观设置', exact: true }).waitFor({ state: 'visible' })
  await legacyPage.waitForFunction(() => document.querySelector('[data-testid="appearance-preset-aero"]')
    ?.getAttribute('aria-pressed') === 'true')
  assert.equal(await legacyPage.getByLabel('碎片数量', { exact: true }).inputValue(), '950', '迁入后高级参数仍完整可用')

  await legacyPage.locator('.appearance-advanced summary').click()
  await legacyPage.locator('.appearance-color-control input[type="color"]').first().fill('#b96643')
  await legacyPage.getByRole('button', { name: '保存背景' }).click()
  const saveFeedback = legacyPage.locator('.appearance-feedback[data-tone]')
  await saveFeedback.waitFor({ state: 'visible' })
  assert.equal((await saveFeedback.innerText()).trim(), '背景已保存。')
  const savedPreferences = await legacyPage.evaluate(async () => {
    const response = await fetch('/api/v1/account/preferences', { credentials: 'same-origin', cache: 'no-store' })
    return { status: response.status, body: await response.json() }
  })
  assert.equal(savedPreferences.status, 200, JSON.stringify(savedPreferences.body))
  assert.equal(savedPreferences.body.appearance.preset, 'aero')
  assert.equal(savedPreferences.body.appearance.parameters.aero.primary, '#b96643')
  assert.equal(savedPreferences.body.appearance.parameters.aero.count, 950)
  assert.equal(savedPreferences.body.workspaceId, fixture.adminWorkspaceId)

  await stopOwnedProcessTree(child)
  child = undefined
  child = spawnNpm('npm start', dataDirectory, port)
  await waitForOutput(child, /工作台就绪/u)
  await waitForReady(baseUrl)

  const cleanContext = await browser.newContext({ viewport: { width: 1365, height: 900 }, reducedMotion: 'reduce' })
  contexts.add(cleanContext)
  const cleanPage = await cleanContext.newPage()
  await login(cleanPage, baseUrl, adminAccount)
  await openSettings(cleanPage)
  await cleanPage.getByRole('button', { name: '外观设置', exact: true }).click()
  await cleanPage.getByRole('heading', { level: 2, name: '外观设置', exact: true }).waitFor({ state: 'visible' })
  await cleanPage.waitForFunction(() => document.querySelector('[data-testid="appearance-preset-aero"]')
    ?.getAttribute('aria-pressed') === 'true')
  assert.equal(await cleanPage.locator('.appearance-color-control input[type="color"]').first().inputValue(),
    '#b96643', '干净浏览器上下文从 SQLite 恢复外观')
  assert.equal(await cleanPage.getByLabel('碎片数量', { exact: true }).inputValue(), '950', '重启后恢复已保存的高级参数')
  assert.equal(await cleanPage.locator('.workbench-background-canvas').getAttribute('data-preset'), 'aero',
    '正式页面背景由 SQLite 中的偏好驱动')
  const restoredPreferences = await cleanPage.evaluate(async () => {
    const response = await fetch('/api/v1/account/preferences', { credentials: 'same-origin', cache: 'no-store' })
    return response.json()
  })
  assert.deepEqual(restoredPreferences, {
    appearance: normalizeAppearance({
      ...legacyAppearance,
      parameters: {
        ...legacyAppearance.parameters,
        aero: { ...legacyAppearance.parameters.aero, primary: '#b96643' },
      },
    }),
    workspaceId: fixture.adminWorkspaceId,
  })

  await legacyContext.close()
  contexts.delete(legacyContext)
  await cleanContext.close()
  contexts.delete(cleanContext)
})

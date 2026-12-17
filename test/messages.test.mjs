import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import test from 'node:test'
import { launchHeadlessChromePage } from '../scripts/headless-chrome.mjs'
import { schemaMigrations } from '../server/storage/migrate.mjs'

const projectDirectory = path.resolve(import.meta.dirname, '..')
const execFileAsync = promisify(execFile)
const accounts = [
  { username: 'admin', password: 'synthetic-message-admin-only' },
  { username: 'p5-message-owner', password: 'synthetic-message-owner-only' },
  { username: 'p5-message-peer', password: 'synthetic-message-peer-only' },
  { username: 'p5-message-other', password: 'synthetic-message-other-only' },
]

function safeOutput(output) {
  let safe = output
  for (const { password } of accounts) safe = safe.replaceAll(password, '[已隐藏]')
  return safe.replace(/初始管理员口令 [A-Za-z0-9_-]{32}/gu, '初始管理员口令 [已隐藏]')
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
    stdio: ['pipe', 'pipe', 'pipe'],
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

function waitForOutput(child, pattern, { from = 0, timeoutMs = 20_000 } = {}) {
  if (pattern.test(child.outputText.slice(from))) return Promise.resolve()

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout)
      child.outputWaiters.delete(waiter)
      child.off('exit', onExit)
    }
    const onExit = (code, signal) => {
      cleanup()
      reject(new Error(`受管进程提前退出，code=${code}, signal=${signal}。output=${safeOutput(child.outputText)}`))
    }
    const waiter = {
      check() {
        if (pattern.test(child.outputText.slice(from))) {
          cleanup()
          resolve()
        }
      },
    }
    const timeout = setTimeout(() => {
      cleanup()
      reject(new Error(`等待受管进程输出超时。output=${safeOutput(child.outputText)}`))
    }, timeoutMs)
    child.outputWaiters.add(waiter)
    child.once('exit', onExit)
  })
}

function waitForExit(child, timeoutMs = 15_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('受管进程退出超时')), timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timeout)
      resolve({ code, signal })
    })
  })
}

async function stopOwnedProcessTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return waitForExit(child)
  await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
    windowsHide: true,
    timeout: 10_000,
  }).catch(error => {
    if (child.exitCode === null && child.signalCode === null) throw error
  })
  return waitForExit(child)
}

async function resetAdminAndAddMembers(dataDirectory, port, children) {
  const passwordCommands = [
    ['npm run workbench -- user reset-password --username admin', accounts[0]],
    ['npm run workbench -- user add --username p5-message-owner', accounts[1]],
    ['npm run workbench -- user add --username p5-message-peer', accounts[2]],
    ['npm run workbench -- user add --username p5-message-other', accounts[3]],
  ]

  for (const [command, account] of passwordCommands) {
    const child = spawnNpm(command, dataDirectory, port)
    children.add(child)
    try {
      await waitForOutput(child, /口令/u)
      let outputOffset = child.outputText.length
      child.stdin.write(`${account.password}\n`)
      await waitForOutput(child, /确认.*口令/u, { from: outputOffset })
      outputOffset = child.outputText.length
      child.stdin.write(`${account.password}\n`)
      child.stdin.end()
      const exit = await waitForExit(child)
      assert.equal(exit.code, 0, safeOutput(child.outputText))
      assert.equal(child.outputText.includes(account.password), false, 'CLI 不回显口令')
    } finally {
      await stopOwnedProcessTree(child).catch(() => {})
      children.delete(child)
    }
  }
}

function requestJson(baseUrl, route, {
  method = 'GET', body, cookie, csrf, origin = baseUrl, idempotencyKey, host, timeoutMs = 8_000,
} = {}) {
  const target = new URL(route, baseUrl)
  const headers = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (cookie) headers.Cookie = cookie
  if (csrf) headers['X-Workbench-CSRF'] = csrf
  if (origin !== null) headers.Origin = origin
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
  if (host) headers.Host = host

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
        let bodyValue = null
        try {
          bodyValue = text ? JSON.parse(text) : null
        } catch (error) {
          reject(new Error(`响应不是 JSON：${text}`, { cause: error }))
          return
        }
        resolve({ status: response.statusCode, headers: response.headers, text, body: bodyValue })
      })
    })
    request.setTimeout(timeoutMs, () => request.destroy(new Error(`请求超时：${method} ${route}`)))
    request.once('error', reject)
    if (body !== undefined) request.write(JSON.stringify(body))
    request.end()
  })
}

async function waitForReady(baseUrl, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const result = await requestJson(baseUrl, '/api/v1/health', { timeoutMs: 2_000 })
      assert.equal(result.status, 200, result.text)
      assert.deepEqual(result.body, { state: 'ready' })
      return
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') throw error
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  throw new Error('等待本机健康检查就绪超时')
}

function assertProblem(result, status, code) {
  assert.equal(result.status, status, result.text)
  assert.equal(result.body?.code, code, result.text)
  assert.match(result.headers['content-type'] ?? '', /^application\/problem\+json/iu)
}

function cookieFrom(response) {
  const setCookie = response.headers['set-cookie']?.[0]
  assert.ok(setCookie, '登录响应应设置会话 Cookie')
  assert.match(setCookie, /HttpOnly/iu)
  assert.match(setCookie, /SameSite=Strict/iu)
  assert.match(setCookie, /Path=\/api\/v1/iu)
  return setCookie.split(';', 1)[0]
}

async function login(baseUrl, account, priorCookie) {
  const response = await requestJson(baseUrl, '/api/v1/session', {
    method: 'POST', cookie: priorCookie,
    body: { username: account.username, password: account.password },
  })
  assert.equal(response.status, 200, response.text)
  assert.equal(response.body?.user?.username, account.username)
  const cookie = cookieFrom(response)
  const current = await requestJson(baseUrl, '/api/v1/session', { cookie })
  assert.equal(current.status, 200, current.text)
  assert.ok(current.body?.csrfToken)
  return { cookie, csrf: current.body.csrfToken, user: current.body.user }
}

async function addMember(baseUrl, admin, workspaceId, username, userId) {
  const response = await requestJson(baseUrl, `/api/v1/workspaces/${workspaceId}/members/${userId}`, {
    method: 'PUT', cookie: admin.cookie, csrf: admin.csrf,
    body: { role: 'member', status: 'active', permissions: [], expectedVersion: null },
  })
  assert.equal(response.status, 201, response.text)
  assert.equal(response.body?.username, username)
  assert.deepEqual(response.body?.permissions, [])
  return response.body
}

function readUserId(databasePath, username) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const row = database.prepare('SELECT id FROM users WHERE username = ?').get(username)
    assert.ok(row, `CLI 应创建账号 ${username}`)
    return row.id
  } finally {
    database.close()
  }
}

function readMessageCount(databasePath, workspaceId) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    return database.prepare('SELECT COUNT(*) AS count FROM raw_messages WHERE workspace_id = ?')
      .get(workspaceId).count
  } finally {
    database.close()
  }
}

function readSubmittedMessage(databasePath, workspaceId, ownerId, submissionId, originalText) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const receipts = database.prepare(`
      SELECT submission_id, message_id FROM ingress_receipts
      WHERE workspace_id = ? AND owner_user_id = ? AND submission_id = ?
    `).all(workspaceId, ownerId, submissionId)
    const messages = database.prepare(`
      SELECT m.id, r.original_text FROM messages m
      JOIN raw_messages r ON r.workspace_id = m.workspace_id AND r.id = m.raw_id
      WHERE m.workspace_id = ? AND m.owner_user_id = ? AND r.original_text = ?
    `).all(workspaceId, ownerId, originalText)
    return { receipts, messages }
  } finally {
    database.close()
  }
}

async function waitForBrowserPage(connection, expression, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await connection.evaluate(expression)) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const state = await connection.evaluate(`(() => ({
    href: location.href,
    currentSection: document.querySelector('[aria-current="page"]')?.textContent?.trim() || null,
    composerOpen: document.querySelector('.message-composer-dialog')?.open ?? false,
    inspectorRecord: document.querySelector('.inspector')?.dataset.record || null,
    inspectorTitle: document.querySelector('.inspector .inspector-title')?.textContent?.trim() || null,
    inspectorMessage: document.querySelector('.inspector')?.textContent?.trim().slice(0, 300) || null,
    receiptStatus: document.querySelector('.receipt-panel')?.textContent?.trim().slice(0, 200) || null,
  }))()`).catch(() => null)
  throw new Error(`Chrome 页面等待超时：${label}。state=${JSON.stringify(state)}`)
}

async function browserSetValue(connection, selector, value) {
  const selectorValue = JSON.stringify(selector)
  const inputValue = JSON.stringify(value)
  const changed = await connection.evaluate(`(() => {
    const element = document.querySelector(${selectorValue})
    if (!element) return false
    const prototype = element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : element instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
    if (!setter) return false
    setter.call(element, ${inputValue})
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  assert.equal(changed, true, `Chrome 页面输入控件存在：${selector}`)
}

async function browserClick(connection, selector) {
  const selectorValue = JSON.stringify(selector)
  const clicked = await connection.evaluate(`(() => {
    const element = document.querySelector(${selectorValue})
    if (!element || element.disabled) return false
    element.click()
    return true
  })()`)
  assert.equal(clicked, true, `Chrome 页面按钮存在且可用：${selector}`)
}

async function browserClickButtonText(connection, text) {
  const textValue = JSON.stringify(text)
  const clicked = await connection.evaluate(`(() => {
    const element = Array.from(document.querySelectorAll('button'))
      .find(button => button.textContent.includes(${textValue}) && !button.disabled)
    if (!element) return false
    element.click()
    return true
  })()`)
  assert.equal(clicked, true, `Chrome 页面按钮可用：${text}`)
}

async function calendarLayoutMetrics(connection) {
  return connection.evaluate(`(() => {
    const bounds = selector => {
      const element = document.querySelector(selector)
      if (!element) return null
      const rect = element.getBoundingClientRect()
      return {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      }
    }
    const layout = document.querySelector('.calendar-layout')
    const grid = document.querySelector('.calendar-grid')
    if (!layout || !grid) return null
    return {
      viewport: { width: innerWidth, height: innerHeight },
      layout: bounds('.calendar-layout'),
      layoutColumns: getComputedStyle(layout).gridTemplateColumns,
      calendarPanel: bounds('.calendar-panel'),
      calendarPadding: getComputedStyle(document.querySelector('.calendar-panel')).padding,
      grid: bounds('.calendar-grid'),
      gridColumns: getComputedStyle(grid).gridTemplateColumns,
      dayList: bounds('.day-list'),
    }
  })()`)
}

function calendarLayoutPosition(metrics) {
  const position = ({ x, y, width }) => ({ x, y, width })
  return {
    viewport: metrics.viewport,
    layout: position(metrics.layout),
    layoutColumns: metrics.layoutColumns,
    calendarPanel: position(metrics.calendarPanel),
    calendarPadding: metrics.calendarPadding,
    grid: position(metrics.grid),
    gridColumns: metrics.gridColumns,
    dayList: position(metrics.dayList),
  }
}

async function setBrowserViewport(connection, width, height) {
  await connection.command('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 680,
  })
}

async function selectCalendarMonth(connection, targetMonth) {
  const [targetYear, targetMonthNumber] = targetMonth.split('-').map(Number)
  const targetValue = targetYear * 12 + targetMonthNumber - 1
  for (let attempt = 0; attempt < 36; attempt += 1) {
    const label = await connection.evaluate("document.querySelector('.month-heading h2')?.textContent?.trim() || ''")
    const current = label.match(/(\d{4})\s*年\s*(\d+)\s*月/u)
    assert.ok(current, `日历月份标题可解析：${label}`)
    const currentValue = Number(current[1]) * 12 + Number(current[2]) - 1
    if (currentValue === targetValue) return
    const direction = currentValue < targetValue ? '下个月' : '上个月'
    await browserClick(connection, `.month-toolbar button[aria-label="${direction}"]`)
    await waitForBrowserPage(connection,
      `document.querySelector('.month-heading h2')?.textContent?.trim() !== ${JSON.stringify(label)}`,
      `日历切换至${direction}`)
  }
  const actualMonth = await connection.evaluate("document.querySelector('.month-heading h2')?.textContent?.trim() || ''")
  assert.fail(`日历未到达 ${targetMonth}，当前为 ${actualMonth}`)
}

function deferredValue() {
  let resolve
  const promise = new Promise(accept => { resolve = accept })
  return { promise, resolve }
}

async function startServer(dataDirectory, port, children) {
  const child = spawnNpm('npm start', dataDirectory, port)
  children.add(child)
  child.stdin.end()
  await waitForOutput(child, new RegExp(`工作台就绪 · SQLite 结构 v${schemaMigrations.at(-1).version} ·`, 'u'))
  await waitForReady(`http://127.0.0.1:${port}`)
  return child
}

function workspacePath(workspaceId, suffix = '') {
  return `/api/v1/workspaces/${workspaceId}${suffix}`
}

function todayInShanghaiAtNoon() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date()).filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]))
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, 4)).toISOString()
}

test('Windows npm start 消息提交、幂等、人工复核、事项更新和重启读回', {
  timeout: 180_000,
  skip: process.platform !== 'win32' ? '此回归验证 Windows npm start 进程' : false,
}, async t => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-messages-'))
  const databasePath = path.join(dataDirectory, 'workbench.sqlite')
  const port = await reservePortNumber()
  const baseUrl = `http://127.0.0.1:${port}`
  const children = new Set()
  let browser = null
  let browserConnection = null
  let browserOriginal = null
  let revisedBrowserTitle = null
  let revisedBrowserAction = null

  t.after(async () => {
    await browser?.close().catch(() => {})
    for (const child of children) await stopOwnedProcessTree(child).catch(() => {})
    await rm(dataDirectory, { recursive: true, force: true })
  })

  const initialServer = await startServer(dataDirectory, port, children)
  assert.equal(/初始管理员口令 [A-Za-z0-9_-]{32}/u.test(safeOutput(initialServer.outputText)), false,
    '非交互首启不输出随机口令')
  await stopOwnedProcessTree(initialServer)
  children.delete(initialServer)

  await resetAdminAndAddMembers(dataDirectory, port, children)
  const server = await startServer(dataDirectory, port, children)

  const invalidLogin = await requestJson(baseUrl, '/api/v1/session', {
    method: 'POST', body: { username: accounts[0].username, password: 'wrong-synthetic-password' },
  })
  assertProblem(invalidLogin, 401, 'INVALID_CREDENTIALS')
  assertProblem(await requestJson(baseUrl, '/api/v1/workspaces'), 401, 'LOGIN_REQUIRED')

  const admin = await login(baseUrl, accounts[0])
  const defaultWorkspaces = await requestJson(baseUrl, '/api/v1/workspaces', { cookie: admin.cookie })
  assert.equal(defaultWorkspaces.status, 200, defaultWorkspaces.text)
  assert.equal(defaultWorkspaces.body.items.length, 1)
  const workspaceA = defaultWorkspaces.body.items[0]

  const workspaceBResponse = await requestJson(baseUrl, '/api/v1/workspaces', {
    method: 'POST', cookie: admin.cookie, csrf: admin.csrf,
    idempotencyKey: randomUUID(), body: { name: '消息回归隔离工作区' },
  })
  assert.equal(workspaceBResponse.status, 201, workspaceBResponse.text)
  const workspaceB = workspaceBResponse.body

  const databasePathForUsers = path.join(dataDirectory, 'workbench.sqlite')
  const ownerId = readUserId(databasePathForUsers, accounts[1].username)
  const peerId = readUserId(databasePathForUsers, accounts[2].username)
  const otherId = readUserId(databasePathForUsers, accounts[3].username)
  await addMember(baseUrl, admin, workspaceA.id, accounts[1].username, ownerId)
  await addMember(baseUrl, admin, workspaceA.id, accounts[2].username, peerId)
  await addMember(baseUrl, admin, workspaceB.id, accounts[3].username, otherId)

  const owner = await login(baseUrl, accounts[1])
  const peer = await login(baseUrl, accounts[2])
  const otherWorkspaceUser = await login(baseUrl, accounts[3])
  const inboxPath = workspacePath(workspaceA.id, '/messages')
  const overviewPath = workspacePath(workspaceA.id, '/inbox-overview')
  const otherWorkspaceOverviewPath = workspacePath(workspaceB.id, '/inbox-overview')
  const sourceText = '构建失败。\r\n请补上配置文件并重跑构建。\r\n结果出来后通知陈工。'
  const sourceBody = { text: sourceText, occurredAt: null }
  const submissionId = randomUUID()

  const emptyOverview = { totalMessages: 0, awaitingReview: 0, todayTodos: 0, unreadNotifications: 0 }
  for (const [user, overviewUrl] of [[owner, overviewPath], [peer, overviewPath], [otherWorkspaceUser, otherWorkspaceOverviewPath]]) {
    const response = await requestJson(baseUrl, overviewUrl, { cookie: user.cookie })
    assert.equal(response.status, 200, response.text)
    assert.deepEqual(response.body, emptyOverview, '空工作区摘要均为零')
  }

  const deniedOrigin = await requestJson(baseUrl, inboxPath, {
    method: 'POST', origin: null, cookie: owner.cookie, csrf: owner.csrf,
    idempotencyKey: randomUUID(), body: sourceBody,
  })
  assertProblem(deniedOrigin, 403, 'ORIGIN_DENIED')

  const deniedCsrf = await requestJson(baseUrl, inboxPath, {
    method: 'POST', cookie: owner.cookie, idempotencyKey: randomUUID(), body: sourceBody,
  })
  assertProblem(deniedCsrf, 403, 'CSRF_FAILED')
  assert.equal(readMessageCount(databasePath, workspaceA.id), 0)
  assert.equal((await requestJson(baseUrl, '/api/v1/session', { cookie: owner.cookie })).status, 200,
    'CSRF 拒绝不应注销有效会话')

  const emptyText = await requestJson(baseUrl, inboxPath, {
    method: 'POST', cookie: owner.cookie, csrf: owner.csrf, idempotencyKey: randomUUID(),
    body: { text: ' \r\n\t ', occurredAt: null },
  })
  assertProblem(emptyText, 422, 'TEXT_REQUIRED')
  assert.equal(readMessageCount(databasePath, workspaceA.id), 0)

  const busyDatabase = new DatabaseSync(databasePath)
  let busyTransactionOpen = false
  try {
    busyDatabase.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;')
    busyTransactionOpen = true
    const notReceived = await requestJson(baseUrl, inboxPath, {
      method: 'POST', cookie: owner.cookie, csrf: owner.csrf,
      idempotencyKey: submissionId, body: sourceBody,
    })
    assertProblem(notReceived, 503, 'DB_BUSY')
    assert.equal(readMessageCount(databasePath, workspaceA.id), 0, '数据库繁忙时未保存原文')
  } finally {
    if (busyTransactionOpen) busyDatabase.exec('ROLLBACK')
    busyDatabase.close()
  }

  const received = await requestJson(baseUrl, inboxPath, {
    method: 'POST', cookie: owner.cookie, csrf: owner.csrf,
    idempotencyKey: submissionId, body: sourceBody,
  })
  assert.equal(received.status, 201, received.text)
  assert.equal(received.body.duplicate, false)
  assert.equal(received.body.processingState, 'review_required')
  assert.ok(received.body.messageId)
  assert.ok(received.body.receivedAt)

  const ownerPrivateReviewOverview = await requestJson(baseUrl, overviewPath, { cookie: owner.cookie })
  assert.equal(ownerPrivateReviewOverview.status, 200, ownerPrivateReviewOverview.text)
  assert.deepEqual(ownerPrivateReviewOverview.body, {
    totalMessages: 1, awaitingReview: 1, todayTodos: 0, unreadNotifications: 0,
  }, '提交者的私有待复核消息计入自己的摘要')
  for (const [user, overviewUrl] of [[peer, overviewPath], [otherWorkspaceUser, otherWorkspaceOverviewPath]]) {
    const response = await requestJson(baseUrl, overviewUrl, { cookie: user.cookie })
    assert.equal(response.status, 200, response.text)
    assert.deepEqual(response.body, emptyOverview, '其他成员和工作区看不到该私有消息计数')
  }

  const replay = await requestJson(baseUrl, inboxPath, {
    method: 'POST', cookie: owner.cookie, csrf: owner.csrf,
    idempotencyKey: submissionId, body: sourceBody,
  })
  assert.equal(replay.status, 200, replay.text)
  assert.equal(replay.body.duplicate, true)
  assert.equal(replay.body.messageId, received.body.messageId)
  assert.equal(replay.body.receivedAt, received.body.receivedAt)

  const conflict = await requestJson(baseUrl, inboxPath, {
    method: 'POST', cookie: owner.cookie, csrf: owner.csrf,
    idempotencyKey: submissionId,
    body: { ...sourceBody, text: `${sourceText}\r\n另一个提交` },
  })
  assertProblem(conflict, 409, 'IDEMPOTENCY_CONFLICT')

  const concurrentKey = randomUUID()
  const concurrentBody = { text: '会议结论：周五前回报测试结果。', occurredAt: null }
  const concurrentReceipts = await Promise.all(Array.from({ length: 6 }, () => requestJson(baseUrl, inboxPath, {
    method: 'POST', cookie: owner.cookie, csrf: owner.csrf,
    idempotencyKey: concurrentKey, body: concurrentBody,
  })))
  assert.ok(concurrentReceipts.every(result => result.status === 200 || result.status === 201))
  assert.ok(concurrentReceipts.every(result => result.body.messageId === concurrentReceipts[0].body.messageId))
  assert.equal(new Set(concurrentReceipts.map(result => result.body.receivedAt)).size, 1)
  assert.equal(readMessageCount(databasePath, workspaceA.id), 2)

  const ownerMessages = await requestJson(baseUrl, inboxPath, { cookie: owner.cookie })
  assert.equal(ownerMessages.status, 200, ownerMessages.text)
  const ownerMessageRow = ownerMessages.body.items.find(item => item.id === received.body.messageId)
  assert.ok(ownerMessageRow)
  assert.equal(ownerMessageRow.processingState, 'review_required')
  assert.equal(ownerMessageRow.visibility, 'private')

  const messagePath = workspacePath(workspaceA.id, `/messages/${received.body.messageId}`)
  const detailResponse = await requestJson(baseUrl, messagePath, { cookie: owner.cookie })
  assert.equal(detailResponse.status, 200, detailResponse.text)
  assert.equal(detailResponse.body.text, sourceText)
  assert.equal(detailResponse.body.sourceInfo.channel, 'web')
  assert.equal(detailResponse.body.item, null)

  const manualItem = {
    kind: 'todo',
    title: '补齐构建配置',
    action: '重跑构建并把结果发给陈工',
    assignee: null,
    dueAt: todayInShanghaiAtNoon(),
  }
  const peerMessages = await requestJson(baseUrl, inboxPath, { cookie: peer.cookie })
  assert.equal(peerMessages.status, 200, peerMessages.text)
  assert.equal(peerMessages.body.items.some(item => item.id === received.body.messageId), false)
  assertProblem(await requestJson(baseUrl, messagePath, { cookie: peer.cookie }), 404, 'NOT_FOUND')
  assertProblem(await requestJson(baseUrl, messagePath, { cookie: otherWorkspaceUser.cookie }), 404, 'NOT_FOUND')
  assertProblem(await requestJson(baseUrl, inboxPath, { cookie: otherWorkspaceUser.cookie }), 404, 'NOT_FOUND')

  const sharedMessage = await requestJson(baseUrl, `${messagePath}/visibility`, {
    method: 'PATCH', cookie: owner.cookie, csrf: owner.csrf,
    body: { expectedVersion: detailResponse.body.version, visibility: 'workspace' },
  })
  assert.equal(sharedMessage.status, 200, sharedMessage.text)
  assert.equal((await requestJson(baseUrl, messagePath, { cookie: peer.cookie })).status, 200)
  const peerSharedOverview = await requestJson(baseUrl, overviewPath, { cookie: peer.cookie })
  assert.equal(peerSharedOverview.status, 200, peerSharedOverview.text)
  assert.deepEqual(peerSharedOverview.body, {
    totalMessages: 1, awaitingReview: 1, todayTodos: 0, unreadNotifications: 0,
  }, '只有共享后，工作区成员才看见这条消息的摘要计数')
  const ownerSharedOverview = await requestJson(baseUrl, overviewPath, { cookie: owner.cookie })
  assert.equal(ownerSharedOverview.status, 200, ownerSharedOverview.text)
  assert.equal(ownerSharedOverview.body.totalMessages, 2)
  assert.equal(ownerSharedOverview.body.awaitingReview, 2)
  const deniedPeerReview = await requestJson(baseUrl,
    workspacePath(workspaceA.id, `/messages/${received.body.messageId}/reviews`), {
      method: 'POST', cookie: peer.cookie, csrf: peer.csrf, idempotencyKey: randomUUID(),
      body: { expectedVersion: sharedMessage.body.version, decision: 'manual', item: manualItem },
    })
  assertProblem(deniedPeerReview, 403, 'FORBIDDEN')
  const privateMessage = await requestJson(baseUrl, `${messagePath}/visibility`, {
    method: 'PATCH', cookie: owner.cookie, csrf: owner.csrf,
    body: { expectedVersion: sharedMessage.body.version, visibility: 'private' },
  })
  assert.equal(privateMessage.status, 200, privateMessage.text)
  assertProblem(await requestJson(baseUrl, messagePath, { cookie: peer.cookie }), 404, 'NOT_FOUND')
  const peerPrivateOverview = await requestJson(baseUrl, overviewPath, { cookie: peer.cookie })
  assert.equal(peerPrivateOverview.status, 200, peerPrivateOverview.text)
  assert.deepEqual(peerPrivateOverview.body, emptyOverview, '改回私有后成员摘要不再包含该原文')

  const extraction = await requestJson(baseUrl,
    workspacePath(workspaceA.id, `/messages/${received.body.messageId}/extraction-runs`), {
      method: 'POST', cookie: owner.cookie, csrf: owner.csrf, idempotencyKey: randomUUID(),
      body: { expectedVersion: privateMessage.body.version },
    })
  assertProblem(extraction, 409, 'MODEL_DISABLED')
  const afterDisabledExtraction = await requestJson(baseUrl, messagePath, { cookie: owner.cookie })
  assert.equal(afterDisabledExtraction.status, 200, afterDisabledExtraction.text)
  assert.equal(afterDisabledExtraction.body.text, sourceText)
  assert.equal(afterDisabledExtraction.body.processingState, 'review_required')

  const reviewed = await requestJson(baseUrl,
    workspacePath(workspaceA.id, `/messages/${received.body.messageId}/reviews`), {
      method: 'POST', cookie: owner.cookie, csrf: owner.csrf, idempotencyKey: randomUUID(),
      body: {
        expectedVersion: afterDisabledExtraction.body.version,
        decision: 'manual',
        item: manualItem,
      },
    })
  assert.equal(reviewed.status, 201, reviewed.text)
  assert.equal(reviewed.body.messageId, received.body.messageId)
  assert.equal(reviewed.body.kind, 'todo')
  assert.equal(reviewed.body.title, manualItem.title)
  assert.ok(reviewed.body.id)
  const openTodoOverview = await requestJson(baseUrl, overviewPath, { cookie: owner.cookie })
  assert.equal(openTodoOverview.status, 200, openTodoOverview.text)
  assert.equal(openTodoOverview.body.todayTodos, 1, '今日到期且未完成的待办计入今日摘要')
  const todayItemsPath = workspacePath(workspaceA.id, '/items?kind=todo&state=today')
  const todayTodoItems = await requestJson(baseUrl, todayItemsPath, { cookie: owner.cookie })
  assert.equal(todayTodoItems.status, 200, todayTodoItems.text)
  assert.ok(todayTodoItems.body.items.some(item => item.id === reviewed.body.id), '今日待办列表包含当天到期的未完成事项')

  const reviewedDetail = await requestJson(baseUrl, messagePath, { cookie: owner.cookie })
  assert.equal(reviewedDetail.status, 200, reviewedDetail.text)
  assert.equal(reviewedDetail.body.processingState, 'settled')
  assert.equal(reviewedDetail.body.item.id, reviewed.body.id)
  assert.equal(reviewedDetail.body.item.action, manualItem.action)
  assert.ok(reviewedDetail.body.item.evidence.some(evidence => evidence.origin === 'manual'))

  const hiddenItemPath = workspacePath(workspaceA.id, `/items/${reviewed.body.id}`)
  assertProblem(await requestJson(baseUrl, hiddenItemPath, { cookie: peer.cookie }), 404, 'NOT_FOUND')
  const updateItem = await requestJson(baseUrl, hiddenItemPath, {
    method: 'PATCH', cookie: owner.cookie, csrf: owner.csrf,
    body: {
      expectedVersion: reviewed.body.version,
      changes: { title: '补齐配置并验证构建', action: '重跑构建并发送成功结果给陈工' },
    },
  })
  assert.equal(updateItem.status, 200, updateItem.text)
  assert.equal(updateItem.body.title, '补齐配置并验证构建')
  assert.equal(updateItem.body.action, '重跑构建并发送成功结果给陈工')
  assert.ok(updateItem.body.contentVersion > reviewed.body.contentVersion)
  assert.ok(updateItem.body.evidence.some(evidence => evidence.field === 'title' && evidence.origin === 'manual'))

  const completion = await requestJson(baseUrl, workspacePath(workspaceA.id, `/items/${reviewed.body.id}/completion`), {
    method: 'PUT', cookie: owner.cookie, csrf: owner.csrf,
    body: { expectedVersion: updateItem.body.version, state: 'done' },
  })
  assert.equal(completion.status, 200, completion.text)
  assert.equal(completion.body.id, reviewed.body.id)
  const completionState = completion.body.completionState
  assert.equal(typeof completionState === 'string' ? completionState : completionState?.state, 'done')
  const completedTodoOverview = await requestJson(baseUrl, overviewPath, { cookie: owner.cookie })
  assert.equal(completedTodoOverview.status, 200, completedTodoOverview.text)
  assert.equal(completedTodoOverview.body.todayTodos, 0, '已完成待办不计入今日摘要')
  const completedTodayItems = await requestJson(baseUrl, todayItemsPath, { cookie: owner.cookie })
  assert.equal(completedTodayItems.status, 200, completedTodayItems.text)
  assert.equal(completedTodayItems.body.items.some(item => item.id === reviewed.body.id), false, '完成后从今日待办列表移除')

  const history = await requestJson(baseUrl,
    workspacePath(workspaceA.id, `/messages/${received.body.messageId}/history`), { cookie: owner.cookie })
  assert.equal(history.status, 200, history.text)
  assert.ok(history.body.items.length >= 3, '历史包含收件、人工复核和事项更改')
  const revision = history.body.items.find(item => item.action === 'item_updated')
  assert.ok(revision, '字段修订写入历史')
  const revisedTitle = revision.changedFields.find(field => field.field === 'title')
  assert.equal(revisedTitle.before, manualItem.title)
  assert.equal(revisedTitle.after, updateItem.body.title)
  assert.equal(revisedTitle.beforeEvidence?.origin, 'manual')
  assert.equal(revisedTitle.afterEvidence?.origin, 'manual')
  const revisedAction = revision.changedFields.find(field => field.field === 'action')
  assert.equal(revisedAction.before, manualItem.action)
  assert.equal(revisedAction.after, updateItem.body.action)
  assert.equal(revisedAction.beforeEvidence?.origin, 'manual')
  assert.equal(revisedAction.afterEvidence?.origin, 'manual')
  assert.equal(completion.body.contentVersion, updateItem.body.contentVersion, '完成状态不改变事项内容版本')

  const notificationText = '发布窗口调整为 12 月 18 日 21:00，请知悉。'
  const notificationReceipt = await requestJson(baseUrl, inboxPath, {
    method: 'POST', cookie: owner.cookie, csrf: owner.csrf,
    idempotencyKey: randomUUID(), body: { text: notificationText, occurredAt: null },
  })
  assert.equal(notificationReceipt.status, 201, notificationReceipt.text)
  const notificationMessagePath = workspacePath(workspaceA.id, `/messages/${notificationReceipt.body.messageId}`)
  const notificationSource = await requestJson(baseUrl, notificationMessagePath, { cookie: owner.cookie })
  assert.equal(notificationSource.status, 200, notificationSource.text)
  const confirmedNotification = await requestJson(baseUrl, `${notificationMessagePath}/reviews`, {
    method: 'POST', cookie: owner.cookie, csrf: owner.csrf, idempotencyKey: randomUUID(),
    body: {
      expectedVersion: notificationSource.body.version,
      decision: 'manual',
      item: {
        kind: 'notification', title: '发布窗口调整', summary: notificationText, priority: null,
      },
    },
  })
  assert.equal(confirmedNotification.status, 201, confirmedNotification.text)
  assert.ok(confirmedNotification.body.evidence.some(evidence => evidence.field === 'summary' && evidence.origin === 'manual'))
  const reviewedNotificationMessage = await requestJson(baseUrl, notificationMessagePath, { cookie: owner.cookie })
  assert.equal(reviewedNotificationMessage.status, 200, reviewedNotificationMessage.text)
  const sharedNotification = await requestJson(baseUrl, `${notificationMessagePath}/visibility`, {
    method: 'PATCH', cookie: owner.cookie, csrf: owner.csrf,
    body: { expectedVersion: reviewedNotificationMessage.body.version, visibility: 'workspace' },
  })
  assert.equal(sharedNotification.status, 200, sharedNotification.text)

  const unreadNotificationItemsPath = workspacePath(workspaceA.id, '/items?kind=notification&state=unread')
  const readNotificationItemsPath = workspacePath(workspaceA.id, '/items?kind=notification&state=read')
  const [ownerUnreadBefore, peerUnreadBefore] = await Promise.all([
    requestJson(baseUrl, unreadNotificationItemsPath, { cookie: owner.cookie }),
    requestJson(baseUrl, unreadNotificationItemsPath, { cookie: peer.cookie }),
  ])
  assert.equal(ownerUnreadBefore.status, 200, ownerUnreadBefore.text)
  assert.equal(peerUnreadBefore.status, 200, peerUnreadBefore.text)
  assert.deepEqual(ownerUnreadBefore.body.items.map(item => item.id), [confirmedNotification.body.id])
  assert.deepEqual(peerUnreadBefore.body.items.map(item => item.id), [confirmedNotification.body.id])
  const ownerNotificationOverviewBefore = await requestJson(baseUrl, overviewPath, { cookie: owner.cookie })
  const peerNotificationOverviewBefore = await requestJson(baseUrl, overviewPath, { cookie: peer.cookie })
  assert.equal(ownerNotificationOverviewBefore.body.unreadNotifications, 1)
  assert.equal(peerNotificationOverviewBefore.body.unreadNotifications, 1)

  const readingPath = workspacePath(workspaceA.id, `/items/${confirmedNotification.body.id}/reading`)
  const markOwnerRead = await requestJson(baseUrl, readingPath, {
    method: 'PUT', cookie: owner.cookie, csrf: owner.csrf, body: { read: true },
  })
  assert.equal(markOwnerRead.status, 200, markOwnerRead.text)
  assert.ok(markOwnerRead.body.readAt)
  const ownerReadItems = await requestJson(baseUrl, readNotificationItemsPath, { cookie: owner.cookie })
  const ownerUnreadAfter = await requestJson(baseUrl, unreadNotificationItemsPath, { cookie: owner.cookie })
  const peerReadAfterOwner = await requestJson(baseUrl, readNotificationItemsPath, { cookie: peer.cookie })
  const peerUnreadAfterOwner = await requestJson(baseUrl, unreadNotificationItemsPath, { cookie: peer.cookie })
  assert.deepEqual(ownerReadItems.body.items.map(item => item.id), [confirmedNotification.body.id])
  assert.equal(ownerUnreadAfter.body.items.length, 0)
  assert.equal(peerReadAfterOwner.body.items.length, 0, '第一位成员已读不会将第二位成员的通知标为已读')
  assert.deepEqual(peerUnreadAfterOwner.body.items.map(item => item.id), [confirmedNotification.body.id])
  assert.ok(ownerReadItems.body.items[0].readAt)
  assert.equal(peerUnreadAfterOwner.body.items[0].readAt, null)
  const [ownerNotificationOverviewAfter, peerNotificationOverviewAfter] = await Promise.all([
    requestJson(baseUrl, overviewPath, { cookie: owner.cookie }),
    requestJson(baseUrl, overviewPath, { cookie: peer.cookie }),
  ])
  assert.equal(ownerNotificationOverviewAfter.body.unreadNotifications, 0)
  assert.equal(peerNotificationOverviewAfter.body.unreadNotifications, 1)
  const [ownerNotificationHistory, peerNotificationHistory] = await Promise.all([
    requestJson(baseUrl, workspacePath(workspaceA.id, `/messages/${notificationReceipt.body.messageId}/history`), { cookie: owner.cookie }),
    requestJson(baseUrl, workspacePath(workspaceA.id, `/messages/${notificationReceipt.body.messageId}/history`), { cookie: peer.cookie }),
  ])
  assert.ok(ownerNotificationHistory.body.items.some(item => item.action === 'reading_changed'
    && item.actor.id === owner.user.id), '已读历史只出现在设置已读的成员记录中')
  assert.equal(peerNotificationHistory.body.items.some(item => item.action === 'reading_changed'), false,
    '第二位成员看不到第一位成员的已读历史')
  const markPeerRead = await requestJson(baseUrl, readingPath, {
    method: 'PUT', cookie: peer.cookie, csrf: peer.csrf, body: { read: true },
  })
  assert.equal(markPeerRead.status, 200, markPeerRead.text)
  const peerNotificationHistoryAfterRead = await requestJson(baseUrl,
    workspacePath(workspaceA.id, `/messages/${notificationReceipt.body.messageId}/history`), { cookie: peer.cookie })
  assert.ok(peerNotificationHistoryAfterRead.body.items.some(item => item.action === 'reading_changed'
    && item.actor.id === peer.user.id), '第二位成员只看到自己的已读历史')

  const relativeText = '发布前请陈工在明天 18:00 前重跑构建，并确认结果。'
  const relativeReceipt = await requestJson(baseUrl, inboxPath, {
    method: 'POST', cookie: owner.cookie, csrf: owner.csrf,
    idempotencyKey: randomUUID(), body: { text: relativeText, occurredAt: null },
  })
  assert.equal(relativeReceipt.status, 201, relativeReceipt.text)
  assert.equal(relativeReceipt.body.processingState, 'review_required')
  const relativeMessagePath = workspacePath(workspaceA.id, `/messages/${relativeReceipt.body.messageId}`)
  const relativeDetail = await requestJson(baseUrl, relativeMessagePath, { cookie: owner.cookie })
  assert.equal(relativeDetail.status, 200, relativeDetail.text)
  assert.equal(relativeDetail.body.reviewReason, 'AMBIGUOUS_TIME', '缺少发送时间时，相对日期必须待复核')
  const manualRelativeTodo = {
    kind: 'todo', title: '重跑发布构建', action: '重跑构建并确认结果',
    assignee: { displayName: '陈工', userId: null }, dueAt: todayInShanghaiAtNoon(),
  }
  const reviewedRelative = await requestJson(baseUrl, `${relativeMessagePath}/reviews`, {
    method: 'POST', cookie: owner.cookie, csrf: owner.csrf, idempotencyKey: randomUUID(),
    body: { expectedVersion: relativeDetail.body.version, decision: 'manual', item: manualRelativeTodo },
  })
  assert.equal(reviewedRelative.status, 201, reviewedRelative.text)
  assert.equal(reviewedRelative.body.dueAt, manualRelativeTodo.dueAt)
  assert.ok(reviewedRelative.body.evidence.some(evidence => evidence.field === 'dueAt'
    && evidence.origin === 'manual' && evidence.quote === null && evidence.start === null && evidence.end === null),
  '人工明确日期保留字段级人工证据')
  const relativeHistory = await requestJson(baseUrl,
    workspacePath(workspaceA.id, `/messages/${relativeReceipt.body.messageId}/history`), { cookie: owner.cookie })
  assert.ok(relativeHistory.body.items.some(item => item.action === 'manual_review'
    && item.changedFields.some(field => field.field === 'dueAt' && field.after === manualRelativeTodo.dueAt
      && field.afterEvidence?.origin === 'manual')),
  '明确日期的人工复核保留前后字段记录')

  const scheduleText = '2026 年 12 月 19 日 23:30 至 2026 年 12 月 20 日 00:30 进行跨日值班交接。'
  const scheduleReceipt = await requestJson(baseUrl, inboxPath, {
    method: 'POST', cookie: owner.cookie, csrf: owner.csrf,
    idempotencyKey: randomUUID(),
    body: { text: scheduleText, occurredAt: '2026-12-15T02:00:00.000Z' },
  })
  assert.equal(scheduleReceipt.status, 201, scheduleReceipt.text)
  const scheduleMessagePath = workspacePath(workspaceA.id, `/messages/${scheduleReceipt.body.messageId}`)
  const scheduleSource = await requestJson(baseUrl, scheduleMessagePath, { cookie: owner.cookie })
  assert.equal(scheduleSource.status, 200, scheduleSource.text)
  const crossDaySchedule = await requestJson(baseUrl, `${scheduleMessagePath}/reviews`, {
    method: 'POST', cookie: owner.cookie, csrf: owner.csrf, idempotencyKey: randomUUID(),
    body: {
      expectedVersion: scheduleSource.body.version,
      decision: 'manual',
      item: {
        kind: 'schedule', title: '跨日值班交接', summary: '进行跨日值班交接',
        startAt: '2026-12-19T15:30:00.000Z', endAt: '2026-12-19T16:30:00.000Z',
      },
    },
  })
  assert.equal(crossDaySchedule.status, 201, crossDaySchedule.text)
  assert.equal(crossDaySchedule.body.startAt, '2026-12-19T15:30:00.000Z')
  assert.equal(crossDaySchedule.body.endAt, '2026-12-19T16:30:00.000Z')
  assert.ok(crossDaySchedule.body.evidence.some(evidence => evidence.field === 'startAt' && evidence.origin === 'manual'))
  const reviewedScheduleMessage = await requestJson(baseUrl, scheduleMessagePath, { cookie: owner.cookie })
  assert.equal(reviewedScheduleMessage.status, 200, reviewedScheduleMessage.text)
  const sharedSchedule = await requestJson(baseUrl, `${scheduleMessagePath}/visibility`, {
    method: 'PATCH', cookie: owner.cookie, csrf: owner.csrf,
    body: { expectedVersion: reviewedScheduleMessage.body.version, visibility: 'workspace' },
  })
  assert.equal(sharedSchedule.status, 200, sharedSchedule.text)

  const scheduleFromBeforeLocalDay = '2026-12-18T16:00:00.000Z'
  const scheduleFirstLocalDayEnd = '2026-12-19T16:00:00.000Z'
  const scheduleSecondLocalDayEnd = '2026-12-20T16:00:00.000Z'
  for (const [from, to, dayLabel] of [
    [scheduleFromBeforeLocalDay, scheduleFirstLocalDayEnd, '12 月 19 日'],
    [scheduleFirstLocalDayEnd, scheduleSecondLocalDayEnd, '12 月 20 日'],
  ]) {
    const query = new URLSearchParams({ kind: 'schedule', from, to })
    const daySchedules = await requestJson(baseUrl, workspacePath(workspaceA.id, `/items?${query}`), { cookie: peer.cookie })
    assert.equal(daySchedules.status, 200, daySchedules.text)
    assert.ok(daySchedules.body.items.some(item => item.id === crossDaySchedule.body.id), `${dayLabel}日历区间包含跨日值班交接`)
  }

  const timezoneBefore = await requestJson(baseUrl, `/api/v1/workspaces/${workspaceA.id}`, { cookie: admin.cookie })
  assert.equal(timezoneBefore.status, 200, timezoneBefore.text)
  assert.equal(timezoneBefore.body.timeZone, 'Asia/Shanghai')
  const todoZoneBefore = await requestJson(baseUrl, messagePath, { cookie: owner.cookie })
  const scheduleZoneBefore = await requestJson(baseUrl, scheduleMessagePath, { cookie: owner.cookie })
  const zoneSnapshot = (detail, kind) => ({
    dueAt: detail.body.item.dueAt ?? null,
    startAt: detail.body.item.startAt ?? null,
    endAt: detail.body.item.endAt ?? null,
    version: detail.body.item.version,
    contentVersion: detail.body.item.contentVersion,
    parseTimeZone: detail.body.sourceInfo.parseTimeZone,
    kind,
  })
  const todoBeforeTimezoneChange = zoneSnapshot(todoZoneBefore, 'todo')
  const scheduleBeforeTimezoneChange = zoneSnapshot(scheduleZoneBefore, 'schedule')
  assert.equal(todoBeforeTimezoneChange.parseTimeZone, 'Asia/Shanghai')
  assert.equal(scheduleBeforeTimezoneChange.parseTimeZone, 'Asia/Shanghai')

  const timezoneChanged = await requestJson(baseUrl, `/api/v1/workspaces/${workspaceA.id}`, {
    method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf,
    body: { expectedVersion: timezoneBefore.body.version, timeZone: 'UTC' },
  })
  assert.equal(timezoneChanged.status, 200, timezoneChanged.text)
  assert.equal(timezoneChanged.body.timeZone, 'UTC')
  const todoZoneAfter = await requestJson(baseUrl, messagePath, { cookie: owner.cookie })
  const scheduleZoneAfter = await requestJson(baseUrl, scheduleMessagePath, { cookie: owner.cookie })
  assert.deepEqual(zoneSnapshot(todoZoneAfter, 'todo'), todoBeforeTimezoneChange,
    '管理员切换时区不改变已确认待办的 UTC 截止时间或版本')
  assert.deepEqual(zoneSnapshot(scheduleZoneAfter, 'schedule'), scheduleBeforeTimezoneChange,
    '管理员切换时区不改变已确认日程的 UTC 起止时刻或版本')

  const timezoneRestored = await requestJson(baseUrl, `/api/v1/workspaces/${workspaceA.id}`, {
    method: 'PATCH', cookie: admin.cookie, csrf: admin.csrf,
    body: { expectedVersion: timezoneChanged.body.version, timeZone: 'Asia/Shanghai' },
  })
  assert.equal(timezoneRestored.status, 200, timezoneRestored.text)

  if (process.env.MESSAGE_WORKBENCH_CHROME_E2E === '1') {
    browser = await launchHeadlessChromePage(baseUrl)
    browserConnection = browser.connection
    const connection = browserConnection
    const loginMethods = new Map()
    const loginPostStatuses = []
    connection.on('Network.requestWillBeSent', event => {
      loginMethods.set(event.requestId, event.request.method)
    })
    connection.on('Network.responseReceived', event => {
      if (new URL(event.response.url).pathname === '/api/v1/session'
          && loginMethods.get(event.requestId) === 'POST' && event.response.status === 401) {
        loginPostStatuses.push(event.response.status)
      }
    })

    await waitForBrowserPage(connection, "document.querySelector('#login-username') !== null", '登录表单')
    await browserSetValue(connection, '#login-username', accounts[0].username)
    await browserSetValue(connection, '#login-password', 'wrong-browser-password')
    await browserClick(connection, '.auth-submit')
    await waitForBrowserPage(connection,
      "document.querySelector('[role=alert]')?.innerText.includes('账号或口令无效')", '浏览器显示登录失败')
    assert.deepEqual(loginPostStatuses, [401])

    await browserSetValue(connection, '#login-password', accounts[0].password)
    await browserClick(connection, '.auth-submit')
    await waitForBrowserPage(connection, "document.querySelector('#workspace-picker') !== null", '登录后工作区')
    await browserSetValue(connection, '#workspace-picker', workspaceB.id)
    await waitForBrowserPage(connection,
      `document.querySelector('#workspace-picker')?.value === ${JSON.stringify(workspaceB.id)}`,
      '切换到指定工作区')
    await browserClickButtonText(connection, '收件箱')
    await waitForBrowserPage(connection, "document.querySelector('section.queue') !== null",
      '指定工作区收件箱加载完成')

    const browserInboxPath = workspacePath(workspaceB.id, '/messages')
    const missingCsrf = await connection.evaluate(`(async () => {
      const response = await fetch(${JSON.stringify(browserInboxPath)}, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: ${JSON.stringify(JSON.stringify({ text: 'CSRF 拒绝的合成正文', occurredAt: null }))},
      })
      const problem = await response.json()
      return { status: response.status, code: problem.code }
    })()`)
    assert.deepEqual(missingCsrf, { status: 403, code: 'CSRF_FAILED' })
    assert.equal(readMessageCount(databasePath, workspaceB.id), 0, '浏览器 CSRF 请求未写入原文')

    await browserClickButtonText(connection, '粘贴消息')
    await waitForBrowserPage(connection, "document.querySelector('dialog[open] #paste-form') !== null", '粘贴消息表单')
    browserOriginal = '浏览器回归：构建失败。\n请在周五 18:00 前修复配置。\n完成后通知陈工。'
    await browserSetValue(connection, 'dialog #message-text', browserOriginal)

    const targetMessageUrl = `${baseUrl}${browserInboxPath}`
    const firstIntercept = deferredValue()
    const busyRetryIntercept = deferredValue()
    const successRetryIntercept = deferredValue()
    let interceptedPosts = 0
    const continueRequest = params => {
      connection.command('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {})
    }
    const onFetchPaused = params => {
      if (params.request.method !== 'POST' || params.request.url !== targetMessageUrl) {
        continueRequest(params)
        return
      }

      const key = Object.entries(params.request.headers || {})
        .find(([name]) => name.toLowerCase() === 'idempotency-key')?.[1]
      const intercepted = {
        key,
        status: params.responseStatusCode,
        body: params.request.postData || null,
      }
      if (interceptedPosts === 0) {
        interceptedPosts += 1
        connection.command('Fetch.failRequest', {
          requestId: params.requestId,
          errorReason: 'Aborted',
        }).then(() => firstIntercept.resolve(intercepted), error => firstIntercept.resolve({ ...intercepted, error: error.message }))
        return
      }
      if (interceptedPosts === 1 || interceptedPosts === 2) {
        const isBusyAttempt = interceptedPosts === 1
        const target = isBusyAttempt ? busyRetryIntercept : successRetryIntercept
        interceptedPosts += 1
        connection.command('Fetch.getResponseBody', { requestId: params.requestId })
          .then(response => ({
            ...intercepted,
            responseBody: response.base64Encoded
              ? Buffer.from(response.body, 'base64').toString('utf8')
              : response.body,
          }))
          .then(async response => {
            await connection.command('Fetch.continueRequest', { requestId: params.requestId })
            target.resolve(response)
          })
          .catch(error => {
            target.resolve({ ...intercepted, error: error.message })
            continueRequest(params)
          })
        return
      }
      continueRequest(params)
    }
    connection.on('Fetch.requestPaused', onFetchPaused)
    await connection.command('Fetch.enable', {
      patterns: [{ urlPattern: `${targetMessageUrl}*`, requestStage: 'Response' }],
    })
    await browserClick(connection, 'dialog button[form="paste-form"]')
    await waitForBrowserPage(connection, "document.querySelector('.receipt-panel.receipt-unknown') !== null",
      '首个已提交请求丢失回包后显示结果未确认')
    assert.equal(await connection.evaluate("document.querySelector('.receipt-panel.receipt-unknown')?.innerText.includes('正文和原请求键仍保留')"), true)

    const firstIntercepted = await firstIntercept.promise
    assert.equal(firstIntercepted.error, undefined, '首个消息回包被浏览器丢弃')
    assert.equal(firstIntercepted.status, 201)
    assert.match(firstIntercepted.key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu)
    if (firstIntercepted.body) assert.deepEqual(JSON.parse(firstIntercepted.body), { text: browserOriginal, occurredAt: null })
    const adminId = readUserId(databasePath, accounts[0].username)
    const savedBeforeRetry = readSubmittedMessage(databasePath, workspaceB.id, adminId, firstIntercepted.key, browserOriginal)
    assert.equal(savedBeforeRetry.receipts.length, 1, '回包丢失前服务端已提交一次回执')
    assert.equal(savedBeforeRetry.messages.length, 1, '回包丢失前服务端已写入一条原文')
    assert.equal(savedBeforeRetry.receipts[0].message_id, savedBeforeRetry.messages[0].id)

    const retryLock = new DatabaseSync(databasePath)
    let retryLockOpen = false
    try {
      retryLock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;')
      retryLockOpen = true
      await browserClick(connection, '.receipt-panel.receipt-unknown button')
      const busyRetry = await busyRetryIntercept.promise
      assert.equal(busyRetry.error, undefined, '数据库繁忙响应已传回浏览器')
      assert.equal(busyRetry.status, 503)
      assert.equal(busyRetry.key, firstIntercepted.key, '数据库繁忙时 UI 沿用首次提交 ID')
      assert.equal(busyRetry.body, firstIntercepted.body, '数据库繁忙时 UI 沿用首次提交正文')
      const busyProblem = JSON.parse(busyRetry.responseBody)
      assert.equal(busyProblem.status, 503)
      assert.equal(busyProblem.code, 'DB_BUSY')
      assert.match(busyProblem.type, /db-busy$/u)
      assert.equal(busyProblem.detail, '本机数据库繁忙，请稍后重试。')
      assert.equal(busyProblem.retryable, true)
    } finally {
      if (retryLockOpen) retryLock.exec('ROLLBACK')
      retryLock.close()
    }
    await waitForBrowserPage(connection,
      "document.querySelector('.receipt-panel.receipt-unknown .problem-detail')?.innerText.includes('数据库繁忙')",
      '503 后仍显示结果未确认并保留可重试状态')
    assert.equal(readSubmittedMessage(databasePath, workspaceB.id, adminId, firstIntercepted.key, browserOriginal).receipts.length, 1,
      '503 同键重试未新增回执')
    assert.equal(readMessageCount(databasePath, workspaceB.id), 1, '503 同键重试未新增原文')

    await browserClick(connection, '.receipt-panel.receipt-unknown button')
    const successRetry = await successRetryIntercept.promise
    assert.equal(successRetry.error, undefined, '第三次同键重试回包继续给浏览器')
    assert.equal(successRetry.status, 200)
    assert.equal(successRetry.key, firstIntercepted.key, '第三次重试沿用首次提交 ID')
    assert.equal(successRetry.body, firstIntercepted.body, '第三次重试沿用首次提交正文')
    assert.deepEqual(JSON.parse(successRetry.responseBody).duplicate, true)
    await waitForBrowserPage(connection, "document.querySelector('.receipt-panel.receipt-received') !== null",
      '同键重试后显示已入箱回执')
    assert.equal(await connection.evaluate("document.querySelector('.receipt-panel.receipt-received')?.innerText.includes('同次提交')"), true)
    await connection.command('Fetch.disable')
    connection.off('Fetch.requestPaused', onFetchPaused)
    const savedAfterRetry = readSubmittedMessage(databasePath, workspaceB.id, adminId, firstIntercepted.key, browserOriginal)
    assert.equal(savedAfterRetry.receipts.length, 1)
    assert.equal(savedAfterRetry.messages.length, 1)

    await browserClickButtonText(connection, '查看原文')
    await waitForBrowserPage(connection,
      `document.querySelector('#original-text')?.textContent === ${JSON.stringify(browserOriginal)}`,
      '原文详情保留换行')
    await browserClick(connection, '.inspector .source-info summary')
    await waitForBrowserPage(connection,
      `document.querySelector('.inspector .source-info[open]')?.innerText.includes(${JSON.stringify(accounts[0].username)})`,
      '来源详情展开并显示提交人')
    assert.equal(await connection.evaluate("document.querySelector('.inspector')?.innerText.includes('待复核')"), true)
    await browserClickButtonText(connection, '人工复核')
    await waitForBrowserPage(connection, "document.querySelector('dialog[open] #edit-form #review-title') !== null", '人工复核表单')
    const browserTitle = '浏览器确认的构建待办'
    const browserAction = '重跑构建并向陈工发送结果'
    await browserSetValue(connection, '#review-title', browserTitle)
    await browserSetValue(connection, '#review-action', browserAction)
    await browserClick(connection, 'dialog button[form="edit-form"]')
    await waitForBrowserPage(connection,
      `document.querySelector('.inspector')?.innerText.includes(${JSON.stringify(browserTitle)})`,
      '人工复核保存事项')
    assert.equal(await connection.evaluate(`document.querySelector('.inspector')?.innerText.includes(${JSON.stringify(browserAction)})`), true)

    await browserClickButtonText(connection, '修订字段')
    await waitForBrowserPage(connection, "document.querySelector('dialog[open] #edit-form #review-title') !== null", '事项修订表单')
    revisedBrowserTitle = '浏览器修订后的构建待办'
    revisedBrowserAction = '重跑构建并通知陈工验收'
    await browserSetValue(connection, '#review-title', revisedBrowserTitle)
    await browserSetValue(connection, '#review-action', revisedBrowserAction)
    await browserClick(connection, 'dialog button[form="edit-form"]')
    await waitForBrowserPage(connection,
      `document.querySelector('.inspector')?.innerText.includes(${JSON.stringify(revisedBrowserTitle)})`,
      '事项修订保存')
    assert.equal(await connection.evaluate(`document.querySelector('.inspector')?.innerText.includes(${JSON.stringify(revisedBrowserAction)})`), true)

    await browserClickButtonText(connection, '完成待办')
    await waitForBrowserPage(connection, "Array.from(document.querySelectorAll('.inspector button')).some(button => button.innerText.trim() === '重新打开')",
      '待办标记完成')
    await connection.evaluate(`(() => {
      const disclosure = document.querySelector('.inspector .history-panel')
      if (disclosure && !disclosure.open) disclosure.querySelector('summary')?.click()
    })()`)
    await waitForBrowserPage(connection,
      "Array.from(document.querySelectorAll('.inspector .history-panel[open] .history-list li strong')).some(label => label.innerText === '完成待办')",
      '处理记录展开并显示完成动作')
    await browserClick(connection, '[data-testid="account-menu-toggle"]')
    await waitForBrowserPage(connection, "Array.from(document.querySelectorAll('button')).some(button => button.innerText.trim() === '退出')", '账号菜单打开')
    await browserClickButtonText(connection, '退出')
    await waitForBrowserPage(connection, "document.querySelector('#login-username') !== null", '退出后返回登录页')
  }

  await stopOwnedProcessTree(server)
  children.delete(server)
  const restartedServer = await startServer(dataDirectory, port, children)

  if (browserConnection) {
    const connection = browserConnection
    await browserSetValue(connection, '#login-username', accounts[0].username)
    await browserSetValue(connection, '#login-password', accounts[0].password)
    await browserClick(connection, '.auth-submit')
    await waitForBrowserPage(connection, "document.querySelector('#workspace-picker') !== null", '重启后重新登录')
    await waitForBrowserPage(connection,
      `document.querySelector('#workspace-picker')?.value === ${JSON.stringify(workspaceB.id)}`,
      '重启后恢复所选工作区')
    await browserClickButtonText(connection, '收件箱')
    await waitForBrowserPage(connection,
      `Array.from(document.querySelectorAll('.queue-list button.message-row')).some(button => button.innerText.includes(${JSON.stringify(revisedBrowserTitle)}))`,
      '重启后读取收件箱')
    const rowClicked = await connection.evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('.queue-list button.message-row'))
        .find(button => button.textContent.includes(${JSON.stringify(revisedBrowserTitle)}))
      if (!row) return false
      row.click()
      return true
    })()`)
    assert.equal(rowClicked, true, '重启后收件箱可选择已复核事项')
    await waitForBrowserPage(connection,
      `document.querySelector('#original-text')?.textContent === ${JSON.stringify(browserOriginal)}`,
      '重启后浏览器读回原文')
    assert.equal(await connection.evaluate(`document.querySelector('.inspector')?.innerText.includes(${JSON.stringify(revisedBrowserTitle)})`), true)
    assert.equal(await connection.evaluate(`document.querySelector('.inspector')?.innerText.includes(${JSON.stringify(revisedBrowserAction)})`), true)
    assert.equal(await connection.evaluate("Array.from(document.querySelectorAll('.inspector button')).some(button => button.innerText.trim() === '重新打开')"), true)

    await browserSetValue(connection, '#workspace-picker', workspaceA.id)
    await waitForBrowserPage(connection,
      `document.querySelector('#workspace-picker')?.value === ${JSON.stringify(workspaceA.id)}`,
      '切换到含跨日事项的发布工作区')
    await browserClickButtonText(connection, '日历')
    await waitForBrowserPage(connection, "document.querySelector('.calendar-layout[aria-busy=\"false\"]') !== null",
      '正式页面日历加载完成')
    await selectCalendarMonth(connection, '2026-12')
    for (const day of ['19', '20']) {
      await browserClick(connection, `.calendar-grid .day[aria-label^="12月${day}日"]`)
      await waitForBrowserPage(connection,
        `Array.from(document.querySelectorAll('.day-list .event-card h3')).some(heading => heading.innerText.trim() === '跨日值班交接')`,
        `正式日历 ${day} 日显示跨日值班交接`)
    }
    const formalCalendarMetrics = await calendarLayoutMetrics(connection)
    assert.ok(formalCalendarMetrics, '正式日历在目标视口有完整布局')
    await setBrowserViewport(connection, 390, 844)
    await waitForBrowserPage(connection,
      "document.querySelector('.calendar-layout') && innerWidth === 390 && innerHeight === 844",
      '正式日历切换到窄屏视口')
    for (const day of ['19', '20']) {
      await browserClick(connection, `.calendar-grid .day[aria-label^="12月${day}日"]`)
      await waitForBrowserPage(connection,
        `Array.from(document.querySelectorAll('.day-list .event-card h3')).some(heading => heading.innerText.trim() === '跨日值班交接')`,
        `正式窄屏日历 ${day} 日显示跨日值班交接`)
    }
    const formalNarrowCalendarMetrics = await calendarLayoutMetrics(connection)
    assert.ok(formalNarrowCalendarMetrics, '正式窄屏日历在目标视口有完整布局')
    await setBrowserViewport(connection, 1365, 900)
    await waitForBrowserPage(connection, 'innerWidth === 1365 && innerHeight === 900',
      '正式日历恢复到宽屏视口')

    await connection.command('Page.navigate', { url: `${baseUrl}/prototype/index.html` })
    await waitForBrowserPage(connection,
      "document.querySelector('#workspace-picker') && document.querySelector('#navigation .nav-item')",
      '已确认 P3 原型打开')
    await browserSetValue(connection, '#workspace-picker', 'personal')
    await waitForBrowserPage(connection, "document.querySelector('#workspace-picker')?.value === 'personal'",
      'P3 原型切换到个人预约工作区')
    await browserClickButtonText(connection, '日历')
    await waitForBrowserPage(connection, "document.querySelector('.calendar-layout') !== null",
      'P3 日历打开')
    await selectCalendarMonth(connection, '2026-12')
    for (const day of ['19', '20']) {
      await browserClick(connection, `.calendar-grid .day[data-value="2026-12-${day}"]`)
      await waitForBrowserPage(connection,
        `Array.from(document.querySelectorAll('.day-list .event-card h3')).some(heading => heading.innerText.trim() === '跨日值班交接')`,
        `P3 日历 ${day} 日显示跨日值班交接`)
    }
    const prototypeCalendarMetrics = await calendarLayoutMetrics(connection)
    assert.ok(prototypeCalendarMetrics, 'P3 日历在目标视口有完整布局')
    assert.deepEqual(calendarLayoutPosition(prototypeCalendarMetrics), calendarLayoutPosition(formalCalendarMetrics),
      'P3 与正式日历在 1365×900 视口下的列、宽度和元素位置一致')
    await setBrowserViewport(connection, 390, 844)
    await waitForBrowserPage(connection,
      "document.querySelector('.calendar-layout') && innerWidth === 390 && innerHeight === 844",
      'P3 日历切换到窄屏视口')
    for (const day of ['19', '20']) {
      await browserClick(connection, `.calendar-grid .day[data-value="2026-12-${day}"]`)
      await waitForBrowserPage(connection,
        `Array.from(document.querySelectorAll('.day-list .event-card h3')).some(heading => heading.innerText.trim() === '跨日值班交接')`,
        `P3 窄屏日历 ${day} 日显示跨日值班交接`)
    }
    const prototypeNarrowCalendarMetrics = await calendarLayoutMetrics(connection)
    assert.deepEqual(calendarLayoutPosition(prototypeNarrowCalendarMetrics), calendarLayoutPosition(formalNarrowCalendarMetrics),
      'P3 与正式日历在 390×844 视口下的列、宽度和元素位置一致')
  }

  const restartedOwner = await login(baseUrl, accounts[1])
  const restartedMessages = await requestJson(baseUrl, inboxPath, { cookie: restartedOwner.cookie })
  assert.equal(restartedMessages.status, 200, restartedMessages.text)
  assert.equal(restartedMessages.body.items.filter(item => item.id === received.body.messageId).length, 1)

  const restartedDetail = await requestJson(baseUrl, messagePath, { cookie: restartedOwner.cookie })
  assert.equal(restartedDetail.status, 200, restartedDetail.text)
  assert.equal(restartedDetail.body.text, sourceText)
  assert.equal(restartedDetail.body.processingState, 'settled')
  assert.equal(restartedDetail.body.item.title, '补齐配置并验证构建')
  assert.equal(restartedDetail.body.item.action, '重跑构建并发送成功结果给陈工')
  const restartedCompletion = restartedDetail.body.item.completionState
  assert.equal(typeof restartedCompletion === 'string' ? restartedCompletion : restartedCompletion?.state, 'done')
  assert.equal(readMessageCount(databasePath, workspaceA.id), 5)
  assert.equal(restartedServer.exitCode, null)
})

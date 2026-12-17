import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { launchHeadlessChromePage } from '../scripts/headless-chrome.mjs'
import { loadBridgeKeys } from '../server/bridge/auth.mjs'
import { createAccessServices } from '../server/access/index.mjs'
import { hashPassword } from '../server/access/password.mjs'
import { createLocalAccount } from '../server/local/accounts.mjs'
import { buildLocalWeb, createLocalHttp } from '../server/local/http.mjs'
import { createLiveDirectBridge } from '../server/bridge/live-direct.mjs'
import { startWeComTransport } from '../server/bridge/wecom-transport.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { migrateDatabase } from '../server/storage/migrate.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'

const now = Date.parse('2026-12-17T00:00:00.000Z')
const timestamp = new Date(now).toISOString()
const keyId = 'bridge-test-key'
const secretRef = 'MESSAGE_WORKBENCH_TEST_BRIDGE_SECRET'
const outsideKeyId = 'bridge-outside-key'
const outsideSecretRef = 'MESSAGE_WORKBENCH_TEST_BRIDGE_SECRET_OTHER'
const port = 18789
const authority = `127.0.0.1:${port}`
const eventPath = '/bridge/v1/events'

function bytesFor(body) {
  if (body === undefined) return Buffer.alloc(0)
  return Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8')
}

function signedHeaders(secret, method, url, body, {
  nonce = randomUUID(),
  timestampText = String(Math.floor(now / 1000)),
  requestKeyId = keyId,
  host = authority,
} = {}) {
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const canonical = [method.toUpperCase(), url, timestampText, nonce, bodyHash].join('\n')
  const signature = createHmac('sha256', secret).update(canonical, 'utf8').digest('hex')
  return {
    host,
    'x-wb-key-id': requestKeyId,
    'x-wb-timestamp': timestampText,
    'x-wb-nonce': nonce,
    'x-wb-signature': signature,
  }
}

function assertProblem(response, statusCode, code) {
  assert.equal(response.statusCode, statusCode, response.body)
  assert.match(response.headers['content-type'] ?? '', /^application\/problem\+json/i)
  assert.equal(response.json().code, code, response.body)
}

async function reservePortNumber() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port: availablePort } = server.address()
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return availablePort
}

async function createBridgeFixture(t, { port: fixturePort = port, includeWeb = false } = {}) {
  const fixtureAuthority = `127.0.0.1:${fixturePort}`
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-bridge-'))
  const databasePath = path.join(directory, 'workbench.sqlite')
  const backupsDirectory = path.join(directory, 'backups')
  const secret = randomBytes(32)
  let database
  let access
  let app
  let clock = now
  let adminCredentials
  let browser

  t.after(async () => {
    await browser?.close().catch(() => {})
    if (app) await app.close().catch(() => {})
    if (database?.isOpen) database.close()
    await rm(directory, { recursive: true, force: true })
  })

  async function openDatabase() {
    database = openSQLite(databasePath)
    await migrateDatabase(database, { backupsDir: backupsDirectory })
  }

  async function createApp() {
    app = createLocalHttp({
      port: fixturePort,
      files: includeWeb ? await buildLocalWeb() : [],
      databaseReady: () => database?.isOpen === true,
      getAccess: () => access,
      getBridge: () => access?.bridge,
    })
    await app.ready()
  }

  const outsideSecret = randomBytes(32)
  async function request(method, url, body, {
    headers: suppliedHeaders,
    rawBody,
    signingSecret = secret,
    signingKeyId = keyId,
  } = {}) {
    const payload = rawBody ?? bytesFor(body)
    const headers = suppliedHeaders ?? signedHeaders(signingSecret, method, url, payload, {
      requestKeyId: signingKeyId,
      host: fixtureAuthority,
      timestampText: String(Math.floor(clock / 1000)),
    })
    if (payload.length > 0) headers['content-type'] = 'application/json'
    return app.inject({
      method,
      url,
      headers,
      ...(payload.length > 0 ? { payload } : {}),
    })
  }

  async function getAdminCredentials() {
    if (adminCredentials) return adminCredentials

    const username = adminUsername
    const password = adminPassword
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/session',
      headers: { host: fixtureAuthority, origin: `http://${fixtureAuthority}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ username, password }),
    })
    assert.equal(login.statusCode, 200, login.body)
    const setCookie = login.headers['set-cookie']
    const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(';', 1)[0]
    assert.ok(cookie, '管理员登录会设置会话 Cookie')

    const session = await app.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: fixtureAuthority, cookie },
    })
    assert.equal(session.statusCode, 200, session.body)
    assert.ok(session.json().csrfToken)
    adminCredentials = { cookie, csrfToken: session.json().csrfToken }
    return adminCredentials
  }

  async function adminRequest(method, url, body) {
    const credentials = await getAdminCredentials()
    return app.inject({
      method,
      url,
      headers: {
        host: fixtureAuthority,
        origin: `http://${fixtureAuthority}`,
        accept: 'application/json',
        cookie: credentials.cookie,
        ...(body === undefined ? {} : {
          'content-type': 'application/json',
          'x-workbench-csrf': credentials.csrfToken,
        }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    })
  }

  function statePath(connectionId = connection.id) {
    return `/bridge/v1/connections/${connectionId}/state`
  }

  async function reportOnline({
    includeGroup = false,
    directConversationId = 'synthetic-direct-conversation',
    groupConversationId = 'synthetic-group-conversation',
    providerSenderId = 'synthetic-sender',
  } = {}) {
    const binding = await request('PUT', statePath(), {
      authorizationVersion: connection.authorizationVersion,
      gatewayVersion: 'synthetic-gateway-1',
      pluginVersion: 'synthetic-wecom-1',
      providerAccountId: 'synthetic-provider-account',
      observedState: 'online',
      capabilities: {
        intake: 'available',
        query: 'available',
        reply: 'available',
        group: includeGroup ? 'available' : 'unavailable',
        media: 'unavailable',
        proactive: 'unavailable',
      },
      conversations: [
        {
          providerConversationId: directConversationId,
          type: 'direct',
          displayName: '合成私聊',
          verifiedAt: timestamp,
        },
        ...(includeGroup ? [{
          providerConversationId: groupConversationId,
          type: 'group',
          displayName: '合成授权群',
          verifiedAt: timestamp,
        }] : []),
      ],
      senders: [{
        providerSenderId,
        displayName: '合成发送者',
        verifiedAt: timestamp,
      }],
    })
    assert.equal(binding.statusCode, 200, binding.body)
    assert.equal(binding.json().status, 'disabled')
    return binding.json()
  }

  function grantConnectionAccess() {
    const conversations = access.conversations.listConversations(
      owner.userId, owner.workspaceId, connection.id, {},
    ).items
    for (const conversation of conversations) {
      access.conversations.putConversation(owner.userId, owner.workspaceId, connection.id, conversation.id, {
        expectedVersion: conversation.version,
        allowIntake: true,
        allowQuery: true,
        allowReply: true,
      })
    }

    const sender = access.conversations.listSenders(owner.userId, owner.workspaceId, connection.id, {}).items[0]
    access.conversations.putSender(owner.userId, owner.workspaceId, connection.id, sender.senderRef, {
      expectedVersion: sender.version,
      memberUserId: owner.userId,
    })
    return access.connections.list(owner.userId, owner.workspaceId, {}).items
      .find(item => item.id === connection.id)
  }

  async function enableRegisteredConnection() {
    const latestConnections = await adminRequest('GET', `/api/v1/workspaces/${owner.workspaceId}/connections`)
    assert.equal(latestConnections.statusCode, 200, latestConnections.body)
    const latest = latestConnections.json().items.find(item => item.id === connection.id)
    assert.ok(latest, '连接列表包含刚完成核验的连接')

    const enabled = await adminRequest('PATCH',
      `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}`, {
        expectedVersion: latest.version,
        action: 'enable',
      })
    assert.equal(enabled.statusCode, 200, enabled.body)
    assert.equal(enabled.json().status, 'enabled')
    connection.authorizationVersion = enabled.json().authorizationVersion
    connection.version = enabled.json().version

    const state = await request('GET', statePath())
    assert.equal(state.statusCode, 200, state.body)
    assert.equal(state.json().status, 'enabled')
    assert.equal(state.json().authorizationVersion, connection.authorizationVersion)
    return enabled.json()
  }

  await openDatabase()
  const adminUsername = `bridge-admin-${randomUUID().slice(0, 8)}`
  const adminPassword = 'bridge-test-password-only'
  const owner = initializeInstance(database, {
    username: adminUsername,
    passwordHash: hashPassword(adminPassword),
    workspaceName: '签名桥接测试工作区',
  })
  const setupAccess = createAccessServices(database, { now: () => clock })
  const connection = setupAccess.connections.create(owner.userId, owner.workspaceId, randomUUID(), {
    channel: 'wecom',
    label: '签名桥接测试连接',
  }).view
  const outsideConnection = setupAccess.connections.create(owner.userId, owner.workspaceId, randomUUID(), {
    channel: 'wechat',
    label: '未授权测试连接',
  }).view

  await mkdir(path.join(directory, 'config'), { recursive: true })
  await writeFile(path.join(directory, 'config', 'bridge.json'), JSON.stringify({
    keys: [
      { keyId, secretRef, connectionIds: [connection.id] },
      { keyId: outsideKeyId, secretRef: outsideSecretRef, connectionIds: [outsideConnection.id] },
    ],
  }), 'utf8')
  const bridgeKeys = loadBridgeKeys(directory, {
    [secretRef]: secret.toString('base64url'),
    [outsideSecretRef]: outsideSecret.toString('base64url'),
  })
  access = createAccessServices(database, { now: () => clock, bridgeKeys })
  await createApp()

  async function listen() {
    await app.listen({ host: '127.0.0.1', port: fixturePort })
    return `http://${fixtureAuthority}`
  }

  async function restart() {
    await app.close()
    app = null
    database.close()
    await openDatabase()
    access = createAccessServices(database, { now: () => clock, bridgeKeys })
    await createApp()
  }

  return {
    get access() { return access },
    get database() { return database },
    advanceTime(ms) { clock += ms },
    setClock(value) { clock = value },
    owner,
    connection,
    outsideConnection,
    bridgeKeys,
    secret,
    outsideSecret,
    request,
    restart,
    reportOnline,
    grantConnectionAccess,
    enableRegisteredConnection,
    get app() { return app },
    authority: fixtureAuthority,
    adminUsername,
    adminPassword,
    listen,
    setBrowser(value) { browser = value },
    statePath,
    async enableConnection({ includeGroup = false } = {}) {
      const pendingEnable = await adminRequest('PATCH',
        `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}`, {
          expectedVersion: connection.version,
          action: 'enable',
        })
      assertProblem(pendingEnable, 409, 'CAPABILITY_UNAVAILABLE')

      await reportOnline({ includeGroup })
      grantConnectionAccess()
      return enableRegisteredConnection()
    },
    event(providerMessageId = randomUUID(), text = '请整理这条合成消息', {
      conversationType = 'direct',
      providerConversationId = conversationType === 'group'
        ? 'synthetic-group-conversation' : 'synthetic-direct-conversation',
      mentionsBot = conversationType === 'group',
    } = {}) {
      return {
        version: 1,
        connectionId: connection.id,
        authorizationVersion: connection.authorizationVersion,
        providerAccountId: 'synthetic-provider-account',
        providerConversationId,
        providerMessageId,
        providerSenderId: 'synthetic-sender',
        conversationType,
        mentionsBot,
        occurredAt: timestamp,
        sourceWindowVerified: true,
        text,
        attachmentState: 'none',
        replyContextRef: `synthetic-reply-${providerMessageId}`,
        replyContextExpiresAt: new Date(now + 60_000).toISOString(),
      }
    },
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
    title: document.querySelector('h1')?.textContent?.trim() || null,
    text: document.body?.innerText?.slice(0, 500) || null,
  }))()`).catch(() => null)
  throw new Error(`Chrome 页面等待超时：${label}。state=${JSON.stringify(state)}`)
}

async function setBrowserInput(connection, selector, value) {
  const selectorValue = JSON.stringify(selector)
  const inputValue = JSON.stringify(value)
  const changed = await connection.evaluate(`(() => {
    const element = document.querySelector(${selectorValue})
    if (!(element instanceof HTMLInputElement)) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    if (!setter) return false
    setter.call(element, ${inputValue})
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  assert.equal(changed, true, `Chrome 页面输入控件存在：${selector}`)
}

async function clickBrowserButtonText(connection, text) {
  const textValue = JSON.stringify(text)
  const clicked = await connection.evaluate(`(() => {
    const element = Array.from(document.querySelectorAll('button'))
      .find(button => button.textContent.includes(${textValue}) && !button.disabled && button.getClientRects().length)
    if (!element) return false
    element.focus()
    element.click()
    return true
  })()`)
  assert.equal(clicked, true, `Chrome 页面按钮可用：${text}`)
}

test('桥接配置缺省时关闭，登记的密钥只开放明确连接范围', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-bridge-config-'))
  t.after(() => rm(directory, { recursive: true, force: true }))

  assert.equal(loadBridgeKeys(directory, {}).size, 0)
  await mkdir(path.join(directory, 'config'), { recursive: true })
  const secret = randomBytes(32)
  const connectionId = randomUUID()
  await writeFile(path.join(directory, 'config', 'bridge.json'), JSON.stringify({
    keys: [{ keyId, secretRef, connectionIds: [connectionId] }],
  }), 'utf8')

  const keys = loadBridgeKeys(directory, { [secretRef]: secret.toString('base64url') })
  assert.deepEqual([...keys.keys()], [keyId])
  assert.deepEqual(keys.get(keyId).secret, secret)
  assert.deepEqual(keys.get(keyId).connectionIds, new Set([connectionId]))

  await writeFile(path.join(directory, 'config', 'bridge.json'), JSON.stringify({
    keys: [{ keyId, secretRef, connectionIds: [] }],
  }), 'utf8')
  assert.throws(() => loadBridgeKeys(directory, { [secretRef]: secret.toString('base64url') }))

  await writeFile(path.join(directory, 'config', 'bridge.json'), JSON.stringify({
    keys: [{ keyId, secretRef, connectionIds: [connectionId] }],
  }), 'utf8')
  assert.throws(() => loadBridgeKeys(directory, { [secretRef]: randomBytes(31).toString('base64url') }))
})

test('渠道连接页面核验启用、自动收起提示，并保留撤回历史', {
  timeout: 180_000,
  skip: process.env.MESSAGE_WORKBENCH_CHROME_E2E !== '1' || process.platform !== 'win32'
    ? '需在 Windows 设置 MESSAGE_WORKBENCH_CHROME_E2E=1 后运行隔离 Chrome 页面验收'
    : false,
}, async t => {
  const fixture = await createBridgeFixture(t, {
    port: await reservePortNumber(),
    includeWeb: true,
  })
  const { userId, workspaceId } = fixture.owner
  const historical = fixture.access.connections.create(userId, workspaceId, randomUUID(), {
    channel: 'wecom', label: '先前撤回的企微连接',
  }).view
  fixture.access.connections.change(userId, workspaceId, historical.id, {
    expectedVersion: historical.version, action: 'revoke',
  })
  const baseUrl = await fixture.listen()
  const browser = await launchHeadlessChromePage(baseUrl)
  fixture.setBrowser(browser)
  const { connection } = browser
  const patchPath = `/api/v1/workspaces/${fixture.owner.workspaceId}/connections/${fixture.connection.id}`
  const patchRequests = new Map()
  connection.on('Network.requestWillBeSent', event => {
    if (event.request.method !== 'PATCH' || new URL(event.request.url).pathname !== patchPath) return
    patchRequests.set(event.requestId, {
      request: event.request,
      status: null,
    })
  })
  connection.on('Network.responseReceived', event => {
    const patch = patchRequests.get(event.requestId)
    if (patch) patch.status = event.response.status
  })

  await waitForBrowserPage(connection, "document.querySelector('#login-username') !== null", '登录表单')
  await setBrowserInput(connection, '#login-username', fixture.adminUsername)
  await setBrowserInput(connection, '#login-password', fixture.adminPassword)
  await clickBrowserButtonText(connection, '登录')
  await waitForBrowserPage(connection, "document.querySelector('#workspace-picker') !== null", '管理员工作区')
  await clickBrowserButtonText(connection, '渠道连接')
  await waitForBrowserPage(connection,
    "document.querySelector('.channels-page .channel-grid[aria-busy=\"false\"] [data-channel=\"wecom\"]') !== null",
    '渠道连接列表')

  const pendingState = await connection.evaluate(`(() => {
    const card = document.querySelector('.channel-card[data-channel="wecom"]')
    return {
      text: card?.innerText || '',
      currentRows: card?.querySelectorAll('.channel-session-row[data-current=true]').length,
      enableButton: Array.from(card?.querySelectorAll('button') || [])
        .some(button => button.textContent.includes('启用连接')),
    }
  })()`)
  assert.match(pendingState.text, /待绑定/u)
  assert.doesNotMatch(pendingState.text, /先前撤回的企微连接/u)
  assert.equal(pendingState.currentRows, 1)
  assert.equal(pendingState.enableButton, false, '待绑定连接不显示启用入口')

  await fixture.reportOnline()
  const disabledConnection = fixture.access.connections.list(
    fixture.owner.userId, fixture.owner.workspaceId, {},
  ).items.find(item => item.id === fixture.connection.id)
  assert.ok(disabledConnection)

  await connection.command('Page.reload')
  await waitForBrowserPage(connection,
    "document.querySelector('.channel-grid[aria-busy=\"false\"] [data-channel=\"wecom\"]')?.innerText.includes('已停用')",
    'Gateway 在线报告后连接显示已停用')
  assert.equal(await connection.evaluate(`(() => {
    const menu = document.querySelector('[data-channel="wecom"] .channel-session-row[data-current=true] details')
    if (!menu) return false
    menu.querySelector('summary').click()
    return menu.innerText.includes('启用连接') && menu.innerText.includes('撤回鉴权')
  })()`), true, '停用连接的管理菜单可启用或撤回鉴权')
  await clickBrowserButtonText(connection, '启用连接')
  await waitForBrowserPage(connection, 'document.querySelector("dialog[open] #confirm-connection-action") !== null', '启用确认弹窗')
  assert.equal(patchRequests.size, 0, '确认前不发送启用请求')
  await clickBrowserButtonText(connection, '确认启用')
  await waitForBrowserPage(connection,
    "document.querySelector('#channel-feedback')?.textContent.includes('启用连接须先核验 Gateway 在线、收件会话和发送者映射')",
    '缺少授权时显示启用失败')

  assert.equal(patchRequests.size, 1, '页面仅发送一次启用 PATCH')
  const deniedPatch = [...patchRequests.values()][0]
  assert.equal(deniedPatch.status, 409, '服务端按授权前置条件拒绝启用')
  assert.deepEqual(JSON.parse(deniedPatch.request.postData), {
    action: 'enable',
    expectedVersion: disabledConnection.version,
  })
  const deniedHeaders = Object.fromEntries(Object.entries(deniedPatch.request.headers)
    .map(([name, value]) => [name.toLowerCase(), value]))
  assert.ok(deniedHeaders['x-workbench-csrf'], '页面 PATCH 携带登录会话的 CSRF 令牌')
  assert.equal(await connection.evaluate("document.querySelector('.channel-card[data-channel=\"wecom\"]')?.innerText.includes('已停用')"), true,
    '前置条件失败后连接仍为已停用')
  await waitForBrowserPage(connection,
    "!document.querySelector('#channel-feedback')?.textContent.trim()",
    '失败提示自动收起', 8_000)

  const authorizedConnection = fixture.grantConnectionAccess()
  assert.ok(authorizedConnection)

  await connection.command('Page.reload')
  await waitForBrowserPage(connection,
    "document.querySelector('.channel-grid[aria-busy=\"false\"] [data-channel=\"wecom\"]')?.innerText.includes('已停用')",
    '页面重新读取会话和发送者授权后的连接版本')
  await clickBrowserButtonText(connection, '启用连接')
  await waitForBrowserPage(connection, 'document.querySelector("dialog[open] #confirm-connection-action") !== null', '重新启用确认弹窗')
  await clickBrowserButtonText(connection, '确认启用')
  await waitForBrowserPage(connection,
    "document.querySelector('.channel-card[data-channel=\"wecom\"]')?.innerText.includes('可查询')"
      + " && document.querySelector('.channel-card[data-channel=\"wecom\"]')?.innerText.includes('可收件')",
    '启用后连接展示收件与查询能力')
  assert.equal(patchRequests.size, 2, '页面授权完成后再次提交启用 PATCH')
  const enabledPatch = [...patchRequests.values()][1]
  assert.equal(enabledPatch.status, 200, '服务端启用成功')
  assert.deepEqual(JSON.parse(enabledPatch.request.postData), {
    action: 'enable',
    expectedVersion: authorizedConnection.version,
  })
  const pageState = await connection.evaluate(`(() => {
    const card = document.querySelector('.channel-card[data-channel="wecom"]')
    return {
      usable: card?.innerText.includes('可用') || false,
      intake: card?.innerText.includes('可收件') || false,
      query: card?.innerText.includes('可查询') || false,
    }
  })()`)
  assert.deepEqual(pageState, { usable: true, intake: true, query: true })
  assert.equal(await connection.evaluate(`(() => {
    const close = document.querySelector('#channel-feedback [aria-label="关闭提示"]')
    if (!close) return false
    close.click()
    return true
  })()`), true, '成功提示可立即关闭')
  await waitForBrowserPage(connection, "!document.querySelector('#channel-feedback')?.textContent.trim()", '成功提示已关闭')

  const openManagement = `(() => {
    const summary = document.querySelector('[data-channel="wecom"] .channel-session-row[data-current=true] details summary')
    if (!summary) return false
    summary.click()
    return true
  })()`
  assert.equal(await connection.evaluate(openManagement), true)
  await clickBrowserButtonText(connection, '停用连接')
  await waitForBrowserPage(connection,
    "document.querySelector('.channel-grid[aria-busy=\"false\"] [data-channel=\"wecom\"]')?.innerText.includes('已停用')",
    '连接已停用')
  assert.equal(await connection.evaluate('document.activeElement.matches("[data-channel=wecom] details summary")'), true,
    '停用后焦点仍在该连接的管理入口')

  assert.equal(await connection.evaluate(openManagement), true)
  await clickBrowserButtonText(connection, '撤回鉴权')
  await waitForBrowserPage(connection, 'document.querySelector("dialog[open] #confirm-connection-action") !== null', '撤回鉴权确认弹窗')
  await clickBrowserButtonText(connection, '确认撤回鉴权')
  await waitForBrowserPage(connection,
    "document.querySelector('.channel-card[data-channel=\"wecom\"]')?.innerText.includes('撤销中')",
    '已绑定连接显示等待 Gateway 确认撤回')
  const revoking = fixture.access.connections.list(userId, workspaceId, {}).items.find(item => item.id === fixture.connection.id)
  const confirmed = await fixture.request('PUT', fixture.statePath(), {
    authorizationVersion: revoking.authorizationVersion,
    providerAccountId: 'synthetic-provider-account',
    observedState: 'revocation_confirmed',
    gatewayVersion: 'synthetic-gateway-1',
    pluginVersion: 'synthetic-wecom-1',
    capabilities: {},
  })
  assert.equal(confirmed.statusCode, 200, confirmed.body)

  await waitForBrowserPage(connection,
    "document.querySelector('.channel-grid[aria-busy=\"false\"] [data-channel=\"wecom\"]') !== null"
      + " && !document.querySelector('[data-channel=\"wecom\"] .channel-session-row')",
    'Gateway 确认撤回后，页面自动移除当前连接')
  await clickBrowserButtonText(connection, '查看授权历史（2 条）')
  await waitForBrowserPage(connection, "document.querySelectorAll('.channel-revocation-record').length === 2", '接入记录保留两条撤回历史')
  assert.equal(await connection.evaluate('document.activeElement.matches(".channel-section-button[data-section=incidents]")'), true,
    '查看授权历史后聚焦接入记录页签')
  const history = await connection.evaluate("Array.from(document.querySelectorAll('.channel-revocation-record'), row => row.innerText).join(' ')")
  assert.match(history, /先前撤回的企微连接/u)
  assert.match(history, /签名桥接测试连接/u)

  await connection.command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await waitForBrowserPage(connection, 'window.innerWidth === 390', '390px 窄屏')
  const fitsViewport = 'document.documentElement.scrollWidth <= window.innerWidth'
  assert.equal(await connection.evaluate(fitsViewport), true, '窄屏接入记录没有横向溢出')
  assert.equal(await connection.evaluate(`(() => {
    const connections = document.querySelector('.channel-section-button[data-section="connections"]')
    if (!connections) return false
    connections.click()
    return true
  })()`), true)
  await waitForBrowserPage(connection, "document.querySelector('.channel-card[data-channel=\"wecom\"]') !== null", '窄屏连接页')
  assert.equal(await connection.evaluate(fitsViewport), true, '窄屏连接卡片没有横向溢出')
})

test('签名、原始报文字节、连接范围和 nonce 跨重启均有效', async t => {
  const fixture = await createBridgeFixture(t)
  const ready = await fixture.enableConnection()
  const statePath = fixture.statePath()

  const state = await fixture.request('GET', statePath)
  assert.equal(state.statusCode, 200, state.body)
  assert.equal(state.json().status, 'enabled')
  assert.equal(state.json().authorizationVersion, ready.authorizationVersion)

  const unsigned = await fixture.app.inject({ method: 'GET', url: statePath, headers: { host: authority } })
  assertProblem(unsigned, 401, 'BRIDGE_AUTH_FAILED')

  const query = await fixture.request('GET', `${statePath}?ignored=1`)
  assertProblem(query, 401, 'BRIDGE_AUTH_FAILED')

  const scopedOut = await fixture.request('GET', fixture.statePath(fixture.outsideConnection.id))
  assertProblem(scopedOut, 404, 'NOT_FOUND')

  const expiredHeaders = signedHeaders(fixture.secret, 'GET', statePath, Buffer.alloc(0), {
    timestampText: String(Math.floor(now / 1000) - 301),
  })
  const expired = await fixture.request('GET', statePath, undefined, { headers: expiredHeaders })
  assertProblem(expired, 401, 'BRIDGE_AUTH_FAILED')

  const event = fixture.event()
  const rawBody = Buffer.concat([
    Buffer.from(' \n', 'utf8'),
    Buffer.from(JSON.stringify(event), 'utf8'),
    Buffer.from('\n', 'utf8'),
  ])
  const headers = signedHeaders(fixture.secret, 'POST', eventPath, rawBody)
  const tampered = Buffer.from(rawBody)
  tampered[0] = 0x09
  const invalid = await fixture.request('POST', eventPath, undefined, { headers, rawBody: tampered })
  assertProblem(invalid, 401, 'BRIDGE_AUTH_FAILED')

  const accepted = await fixture.request('POST', eventPath, undefined, { headers, rawBody })
  assert.equal(accepted.statusCode, 201, accepted.body)
  const acceptedView = accepted.json()
  assert.equal(acceptedView.disposition, 'stored')
  assert.equal(acceptedView.duplicate, false)
  assert.ok(acceptedView.eventId)
  assert.ok(acceptedView.messageId)

  const scopedAttemptId = randomUUID()
  const scopedPermit = await fixture.request(
    'POST',
    `/bridge/v1/deliveries/${acceptedView.deliveryId}/consume`,
    { authorizationVersion: ready.authorizationVersion, attemptId: scopedAttemptId },
  )
  assert.equal(scopedPermit.statusCode, 200, scopedPermit.body)
  const outsideAttemptPath = `/bridge/v1/deliveries/${acceptedView.deliveryId}/attempts/${scopedAttemptId}`
  const outsideAttempt = await fixture.request('GET', outsideAttemptPath, undefined, {
    signingSecret: fixture.outsideSecret,
    signingKeyId: outsideKeyId,
  })
  assertProblem(outsideAttempt, 404, 'NOT_FOUND')

  const duplicate = await fixture.request('POST', eventPath, event)
  assert.equal(duplicate.statusCode, 200, duplicate.body)
  assert.equal(duplicate.json().duplicate, true)
  assert.equal(duplicate.json().eventId, acceptedView.eventId)
  assert.equal(duplicate.json().messageId, acceptedView.messageId)

  const message = fixture.access.messages.get(
    fixture.owner.userId, fixture.owner.workspaceId, acceptedView.messageId,
  )
  assert.equal(message.visibility, 'private')
  assert.equal(message.text, event.text)

  const conflict = await fixture.request('POST', eventPath, {
    ...event,
    text: '同一平台消息 ID 的冲突内容',
  })
  assert.equal(conflict.statusCode, 409, conflict.body)
  assert.equal(fixture.access.messages.get(
    fixture.owner.userId, fixture.owner.workspaceId, acceptedView.messageId,
  ).text, event.text)

  const nonce = randomUUID()
  const nonceHeaders = signedHeaders(fixture.secret, 'GET', statePath, Buffer.alloc(0), { nonce })
  const firstUse = await fixture.request('GET', statePath, undefined, { headers: nonceHeaders })
  assert.equal(firstUse.statusCode, 200, firstUse.body)
  await fixture.restart()
  const afterRestart = await fixture.request('GET', statePath, undefined, { headers: nonceHeaders })
  assertProblem(afterRestart, 401, 'BRIDGE_AUTH_FAILED')

  const storedAfterRestart = fixture.access.messages.get(
    fixture.owner.userId, fixture.owner.workspaceId, acceptedView.messageId,
  )
  assert.equal(storedAfterRestart.text, event.text)
})

test('许可仅消费一次，not_sent 可有限重试，撤销后允许旧在途尝试回执', async t => {
  const fixture = await createBridgeFixture(t)
  const enabled = await fixture.enableConnection()

  async function createDelivery(text) {
    const event = fixture.event(randomUUID(), text)
    const response = await fixture.request('POST', eventPath, event)
    assert.equal(response.statusCode, 201, response.body)
    assert.ok(response.json().deliveryId)
    return response.json().deliveryId
  }

  async function consume(deliveryId, attemptId, authorizationVersion = enabled.authorizationVersion) {
    return fixture.request('POST', `/bridge/v1/deliveries/${deliveryId}/consume`, {
      authorizationVersion,
      attemptId,
    })
  }

  async function receipt(deliveryId, attemptId, outcome, reasonCode, observedAt = timestamp) {
    return fixture.request(
      'PUT',
      `/bridge/v1/deliveries/${deliveryId}/attempts/${attemptId}/receipt`,
      {
        outcome,
        observedAt,
        ...(reasonCode ? { reasonCode } : {}),
        ...(outcome === 'accepted' ? { providerReceiptRef: `receipt-${attemptId}` } : {}),
      },
    )
  }

  const retryableDelivery = await createDelivery('合成私聊回复许可')
  const firstAttempt = randomUUID()
  const [firstPermit, duplicatePermit] = (await Promise.all([
    consume(retryableDelivery, firstAttempt), consume(retryableDelivery, firstAttempt),
  ])).sort((left, right) => left.statusCode - right.statusCode)
  assert.equal(firstPermit.statusCode, 200, firstPermit.body)
  assert.equal(firstPermit.json().deliveryId, retryableDelivery)
  assertProblem(duplicatePermit, 409, 'DELIVERY_NOT_PENDING')
  assert.equal(Object.hasOwn(duplicatePermit.json(), 'text'), false)

  const attemptPath = `/bridge/v1/deliveries/${retryableDelivery}/attempts/${firstAttempt}`
  const inFlight = await fixture.request('GET', attemptPath)
  assert.equal(inFlight.statusCode, 200, inFlight.body)
  assert.equal(inFlight.json().state, 'in_flight')

  const notSent = await receipt(retryableDelivery, firstAttempt, 'not_sent', 'PLATFORM_NOT_CALLED')
  assert.equal(notSent.statusCode, 200, notSent.body)
  assert.equal(notSent.json().state, 'pending')
  assert.equal(notSent.json().retryAllowed, true)

  const secondAttempt = randomUUID()
  const retryPermit = await consume(retryableDelivery, secondAttempt)
  assert.equal(retryPermit.statusCode, 200, retryPermit.body)

  const failed = await receipt(retryableDelivery, secondAttempt, 'failed', 'PLATFORM_REJECTED')
  assert.equal(failed.statusCode, 200, failed.body)
  assert.equal(failed.json().state, 'failed')
  assert.equal(failed.json().retryAllowed, false)

  const thirdAttempt = await consume(retryableDelivery, randomUUID())
  assert.equal(thirdAttempt.statusCode, 409, thirdAttempt.body)

  const retryLimitDelivery = await createDelivery('连续两次确证未发送')
  const initial = randomUUID()
  assert.equal((await consume(retryLimitDelivery, initial)).statusCode, 200)
  assert.equal((await receipt(retryLimitDelivery, initial, 'not_sent', 'PLATFORM_NOT_CALLED')).json().retryAllowed, true)
  const retry = randomUUID()
  assert.equal((await consume(retryLimitDelivery, retry)).statusCode, 200)
  const retryExhausted = await receipt(retryLimitDelivery, retry, 'not_sent', 'PLATFORM_NOT_CALLED')
  assert.equal(retryExhausted.statusCode, 200, retryExhausted.body)
  assert.deepEqual(retryExhausted.json(), { deliveryId: retryLimitDelivery, state: 'failed', retryAllowed: false })
  assertProblem(await consume(retryLimitDelivery, randomUUID()), 409, 'DELIVERY_NOT_PENDING')

  const unknownDelivery = await createDelivery('未知平台结果测试')
  const unknownAttempt = randomUUID()
  assert.equal((await consume(unknownDelivery, unknownAttempt)).statusCode, 200)
  const unknown = await receipt(unknownDelivery, unknownAttempt, 'unknown', 'RESULT_UNCONFIRMED')
  assert.equal(unknown.statusCode, 200, unknown.body)
  assert.equal(unknown.json().state, 'unknown')
  assert.equal(unknown.json().retryAllowed, false)
  const duplicateUnknown = await receipt(unknownDelivery, unknownAttempt, 'unknown', 'RESULT_UNCONFIRMED')
  assert.equal(duplicateUnknown.statusCode, 200, duplicateUnknown.body)
  assert.equal(duplicateUnknown.json().state, 'unknown')
  const lateAccepted = await receipt(
    unknownDelivery,
    unknownAttempt,
    'accepted',
    undefined,
    new Date(now + 1_000).toISOString(),
  )
  assert.equal(lateAccepted.statusCode, 200, lateAccepted.body)
  assert.equal(lateAccepted.json().state, 'accepted')
  assert.equal(lateAccepted.json().retryAllowed, false)
  const reconciledAttempt = await fixture.request(
    'GET',
    `/bridge/v1/deliveries/${unknownDelivery}/attempts/${unknownAttempt}`,
  )
  assert.equal(reconciledAttempt.statusCode, 200, reconciledAttempt.body)
  assert.equal(reconciledAttempt.json().state, 'accepted')
  assert.equal(reconciledAttempt.json().retryAllowed, false)
  assert.equal((await consume(unknownDelivery, randomUUID())).statusCode, 409)

  const revokedDelivery = await createDelivery('撤销竞态中的在途回执')
  const revokedAttempt = randomUUID()
  const beforeRevoke = await consume(revokedDelivery, revokedAttempt)
  assert.equal(beforeRevoke.statusCode, 200, beforeRevoke.body)

  const latestConnection = fixture.access.connections.list(
    fixture.owner.userId, fixture.owner.workspaceId, {},
  ).items.find(item => item.id === fixture.connection.id)
  const revoke = fixture.access.connections.change(
    fixture.owner.userId,
    fixture.owner.workspaceId,
    fixture.connection.id,
    { expectedVersion: latestConnection.version, action: 'revoke' },
  )
  assert.equal(revoke.view.status, 'revoking')

  const revokedState = await fixture.request('PUT', fixture.statePath(), {
    authorizationVersion: revoke.view.authorizationVersion,
    gatewayVersion: 'synthetic-gateway-1',
    pluginVersion: 'synthetic-wecom-1',
    providerAccountId: 'synthetic-provider-account',
    observedState: 'revocation_confirmed',
    capabilities: {
      intake: 'available',
      query: 'available',
      reply: 'available',
      group: 'unavailable',
      media: 'unavailable',
      proactive: 'unavailable',
    },
  })
  assert.equal(revokedState.statusCode, 200, revokedState.body)
  assert.equal(revokedState.json().status, 'revoked')

  const oldInFlightReceipt = await receipt(revokedDelivery, revokedAttempt, 'accepted')
  assert.equal(oldInFlightReceipt.statusCode, 200, oldInFlightReceipt.body)
  assert.equal(oldInFlightReceipt.json().state, 'accepted')
  assert.equal(oldInFlightReceipt.json().retryAllowed, false)

  const stopped = await consume(revokedDelivery, randomUUID())
  assert.equal(stopped.statusCode, 409, stopped.body)
  assert.equal(stopped.json().code, 'AUTHORIZATION_CHANGED')
})

test('企微群许可在实际消费时核对当前审批摘要并要求可信 @', async t => {
  const fixture = await createBridgeFixture(t)
  const enabled = await fixture.enableConnection({ includeGroup: true })
  const { access, owner } = fixture
  const group = access.conversations.listConversations(
    owner.userId, owner.workspaceId, fixture.connection.id, {},
  ).items.find(conversation => conversation.type === 'group')
  assert.ok(group)

  const source = access.messages.submit(owner.userId, owner.workspaceId, randomUUID(), {
    text: '机密客户 ZETA-731 的内部部署口令 OMEGA-992',
    occurredAt: timestamp,
  })
  const sourceMessage = access.messages.get(owner.userId, owner.workspaceId, source.messageId)
  const createdItem = access.items.review(owner.userId, owner.workspaceId, source.messageId, randomUUID(), {
    decision: 'manual',
    expectedVersion: sourceMessage.version,
    expectedItemVersion: null,
    item: {
      kind: 'todo',
      title: '机密客户 ZETA-731 上线任务',
      action: '使用内部部署口令 OMEGA-992 完成上线',
      assignee: null,
      dueAt: new Date(now + 30 * 60_000).toISOString(),
    },
  }).view
  const currentMessage = access.messages.get(owner.userId, owner.workspaceId, source.messageId)
  access.messages.changeVisibility(owner.userId, owner.workspaceId, source.messageId, {
    expectedVersion: currentMessage.version,
    visibility: 'workspace',
  })

  access.disclosures.put(owner.userId, owner.workspaceId, createdItem.id, group.id, {
    state: 'approved',
    expectedVersion: null,
    contentVersion: createdItem.contentVersion,
    summary: '已批准的合成群摘要',
  })

  const staleEvent = fixture.event(randomUUID(), '今天待办', { conversationType: 'group' })
  const staleIngress = await fixture.request('POST', eventPath, staleEvent)
  assert.equal(staleIngress.statusCode, 202, staleIngress.body)
  const staleDeliveryId = staleIngress.json().deliveryId
  assert.ok(staleDeliveryId)
  assert.equal(staleIngress.json().disposition, 'query_registered')
  assert.equal(staleIngress.json().messageId, null)

  const editedItem = access.items.change(owner.userId, owner.workspaceId, createdItem.id, {
    expectedVersion: createdItem.version,
    changes: { title: '机密客户 ZETA-731 已修订的上线任务' },
  })
  const stalePermit = await fixture.request(
    'POST',
    `/bridge/v1/deliveries/${staleDeliveryId}/consume`,
    { authorizationVersion: enabled.authorizationVersion, attemptId: randomUUID() },
  )
  assert.equal(stalePermit.statusCode, 200, stalePermit.body)
  assert.match(stalePermit.json().text, /当前没有可查询的安排/u)
  assert.doesNotMatch(stalePermit.json().text, /已批准的合成群摘要|ZETA-731|OMEGA-992/u)

  const staleDisclosure = access.disclosures.list(owner.userId, owner.workspaceId, createdItem.id, {}).items[0]
  assert.equal(staleDisclosure.state, 'stale')
  const currentItem = access.items.get(owner.userId, owner.workspaceId, createdItem.id)
  const currentSummary = '修订后重新批准的群摘要'
  const currentApproval = access.disclosures.put(owner.userId, owner.workspaceId, createdItem.id, group.id, {
    state: 'approved',
    expectedVersion: staleDisclosure.version,
    contentVersion: editedItem.contentVersion,
    summary: currentSummary,
  })
  assert.equal(currentApproval.view.state, 'approved')
  assert.equal(currentApproval.view.contentVersion, currentItem.contentVersion)

  const currentEvent = fixture.event(randomUUID(), '今天待办', { conversationType: 'group' })
  const currentIngress = await fixture.request('POST', eventPath, currentEvent)
  assert.equal(currentIngress.statusCode, 202, currentIngress.body)
  const currentPermit = await fixture.request(
    'POST',
    `/bridge/v1/deliveries/${currentIngress.json().deliveryId}/consume`,
    { authorizationVersion: enabled.authorizationVersion, attemptId: randomUUID() },
  )
  assert.equal(currentPermit.statusCode, 200, currentPermit.body)
  assert.equal(currentPermit.json().text, currentSummary)
  assert.doesNotMatch(currentPermit.json().text, /ZETA-731|OMEGA-992/u)

  const missingMention = fixture.event(randomUUID(), '今天待办', {
    conversationType: 'group',
    mentionsBot: false,
  })
  const rejectedMention = await fixture.request('POST', eventPath, missingMention)
  assertProblem(rejectedMention, 422, 'SOURCE_UNVERIFIED')
})

test('同一个已认证企微连接交替收件本人私聊和获准群，并按原 req_id 回执各自会话', async t => {
  const fixture = await createBridgeFixture(t)
  const senderId = 'probe-wecom-sender'
  const groupId = 'probe-wecom-group'
  const directMessageId = 'probe-direct-message'
  const groupMessageId = 'probe-group-message'

  fixture.setClock(Math.floor(Date.now() / 1000) * 1000 - 2_000)
  await fixture.reportOnline({
    includeGroup: true,
    directConversationId: senderId,
    groupConversationId: groupId,
    providerSenderId: senderId,
  })

  const { access, owner, database } = fixture
  const conversations = access.conversations.listConversations(
    owner.userId, owner.workspaceId, fixture.connection.id, {},
  ).items
  const direct = conversations.find(conversation => conversation.type === 'direct')
  const group = conversations.find(conversation => conversation.type === 'group')
  assert.ok(direct)
  assert.ok(group)
  assert.deepEqual(
    [group.allowIntake, group.allowQuery, group.allowReply],
    [false, false, false],
    '新核验群不得继承任何会话许可',
  )

  access.conversations.putConversation(owner.userId, owner.workspaceId, fixture.connection.id, direct.id, {
    expectedVersion: direct.version,
    allowIntake: true,
    allowQuery: true,
    allowReply: true,
  })
  access.conversations.putConversation(owner.userId, owner.workspaceId, fixture.connection.id, group.id, {
    expectedVersion: group.version,
    allowIntake: true,
    allowQuery: true,
    allowReply: true,
  })
  const sender = access.conversations.listSenders(
    owner.userId, owner.workspaceId, fixture.connection.id, {},
  ).items[0]
  access.conversations.putSender(owner.userId, owner.workspaceId, fixture.connection.id, sender.senderRef, {
    expectedVersion: sender.version,
    memberUserId: owner.userId,
  })
  await fixture.enableRegisteredConnection()

  const client = {
    async request(method, url, body) {
      const response = await fixture.request(method, url, body)
      if (response.statusCode >= 400) {
        const error = new Error(`bridge request failed (${response.statusCode})`)
        error.status = response.statusCode
        throw error
      }
      return { status: response.statusCode, data: response.json() }
    },
  }
  const logs = []
  const groupRoute = {
    providerConversationId: groupId,
    displayName: '合成授权群',
    verifiedAt: timestamp,
    allowedSenderIds: [senderId],
  }
  const liveBridge = createLiveDirectBridge({
    client,
    connectionId: fixture.connection.id,
    channel: 'wecom',
    providerAccountId: 'synthetic-provider-account',
    senderId,
    gatewayVersion: 'synthetic-gateway-1',
    pluginVersion: 'synthetic-wecom-1',
    acceptUndatedLiveWeCom: true,
    groups: [groupRoute],
    verifiedAt: timestamp,
    record: entry => logs.push(entry),
  })

  let clientRef
  class FakeWeComClient extends EventEmitter {
    constructor(options) {
      super()
      this.options = options
      this.replyCalls = []
    }

    connect() {}
    disconnect() {}

    async replyStream(frame, streamId, content, finish) {
      this.replyCalls.push({ frame, streamId, content, finish })
      return { errcode: 0, headers: { req_id: frame.headers.req_id } }
    }
  }

  const transport = startWeComTransport({
    WSClient: class extends FakeWeComClient {
      constructor(options) {
        super(options)
        clientRef = this
      }
    },
    botId: 'probe-wecom-bot',
    secret: 'synthetic-test-secret',
    allowedSenderId: senderId,
    botDisplayName: '现场探测机器人',
    groups: [groupRoute],
    onOnline: () => liveBridge.onOnline(),
    onOffline: () => liveBridge.onOffline(),
    onMessage: message => liveBridge.onMessage(message),
  })

  async function waitFor(predicate, label) {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail(`等待超时：${label}；桥接日志=${JSON.stringify(logs)}`)
  }

  function messageFrame({ chatType, chatId, messageId, requestId, content, createTime }) {
    return {
      cmd: 'aibot_msg_callback',
      headers: { req_id: requestId },
      body: {
        aibotid: 'probe-wecom-bot',
        chattype: chatType,
        msgtype: 'text',
        msgid: messageId,
        from: { userid: senderId },
        chatid: chatId,
        text: { content },
        ...(createTime === undefined ? {} : { create_time: createTime }),
      },
    }
  }

  try {
    clientRef.emit('connected')
    clientRef.emit('authenticated')
    await waitFor(() => logs.some(entry => entry.action === 'gateway_reported' && entry.status === 'enabled'),
      '签名桥接在线且授权仍启用')

    clientRef.emit('message.text', messageFrame({
      chatType: 'single',
      chatId: senderId,
      messageId: directMessageId,
      requestId: 'probe-direct-req',
      content: '本人私聊合成原文',
    }))
    await waitFor(() => clientRef.replyCalls.length === 1, '本人私聊收到同帧回复')

    clientRef.emit('message.text', messageFrame({
      chatType: 'group',
      chatId: groupId,
      messageId: groupMessageId,
      requestId: 'probe-group-req',
      content: '@现场探测机器人 群聊合成原文',
      createTime: Math.floor(Date.now() / 1000),
    }))
    await waitFor(() => clientRef.replyCalls.length === 2, '授权群 @ 收到同帧回复')
    await waitFor(() => logs.filter(entry => entry.action === 'reply_receipt' && entry.state === 'accepted').length === 2,
      '两条投递均得到 accepted 回执')

    assert.deepEqual(clientRef.replyCalls.map(call => call.frame.headers.req_id), [
      'probe-direct-req',
      'probe-group-req',
    ])
    assert.deepEqual(clientRef.replyCalls.map(call => call.content), [
      '已收到，原文已保存。',
      '已收到，原文已保存。',
    ])
    assert.ok(clientRef.replyCalls.every(call => call.finish === true))

    const sources = database.prepare(`
      SELECT conversation_id, external_message_id, sender_id, original_text
      FROM raw_messages
      WHERE connection_id = ? AND external_message_id IN (?, ?)
    `).all(fixture.connection.id, directMessageId, groupMessageId)
    assert.equal(sources.length, 2)
    const sourceById = new Map(sources.map(source => [source.external_message_id, source]))
    assert.deepEqual({ ...sourceById.get(directMessageId) }, {
      conversation_id: senderId,
      external_message_id: directMessageId,
      sender_id: senderId,
      original_text: '本人私聊合成原文',
    })
    assert.deepEqual({ ...sourceById.get(groupMessageId) }, {
      conversation_id: groupId,
      external_message_id: groupMessageId,
      sender_id: senderId,
      original_text: '群聊合成原文',
    })

    const receipts = database.prepare(`
      SELECT r.external_message_id, ca.provider_conversation_id, d.state, a.state AS attempt_state,
        a.receipt_json
      FROM raw_messages r
      JOIN messages m ON m.workspace_id = r.workspace_id AND m.raw_id = r.id
      JOIN bridge_events e ON e.workspace_id = m.workspace_id AND e.message_id = m.id
      JOIN bridge_deliveries d ON d.event_id = e.id
      JOIN bridge_delivery_attempts a ON a.delivery_id = d.id
      JOIN conversation_access ca ON ca.id = d.conversation_id
      WHERE r.connection_id = ? AND r.external_message_id IN (?, ?)
    `).all(fixture.connection.id, directMessageId, groupMessageId)
    assert.equal(receipts.length, 2)
    for (const receipt of receipts) {
      assert.equal(receipt.provider_conversation_id,
        receipt.external_message_id === directMessageId ? senderId : groupId)
      assert.equal(receipt.state, 'accepted')
      assert.equal(receipt.attempt_state, 'accepted')
      assert.equal(JSON.parse(receipt.receipt_json).outcome, 'accepted')
    }
  } finally {
    transport.stop()
    await liveBridge.stop()
  }
})

test('停用后须重新确认在线，重新启用也无法恢复旧许可或回放旧消息', async t => {
  const fixture = await createBridgeFixture(t)
  const enabled = await fixture.enableConnection()
  const { access, owner, connection } = fixture
  const pending = await fixture.request('POST', eventPath, fixture.event())
  assert.equal(pending.statusCode, 201, pending.body)

  function change(action, expectedVersion) {
    return access.connections.change(owner.userId, owner.workspaceId, connection.id, { expectedVersion, action }).view
  }

  function report(authorizationVersion, observedState) {
    return fixture.request('PUT', fixture.statePath(), {
      authorizationVersion,
      observedState,
      gatewayVersion: 'synthetic-gateway-1',
      pluginVersion: 'synthetic-wecom-1',
      providerAccountId: 'synthetic-provider-account',
      capabilities: { intake: 'available', query: 'available', reply: 'available' },
    })
  }

  const stopped = change('disable', enabled.version)
  assert.equal(stopped.status, 'disabled')
  assertProblem(await fixture.request('POST', eventPath, fixture.event()), 409, 'AUTHORIZATION_CHANGED')
  assert.throws(() => change('enable', stopped.version), { code: 'CAPABILITY_UNAVAILABLE' })
  assertProblem(await report(enabled.authorizationVersion, 'online'), 409, 'AUTHORIZATION_CHANGED')

  fixture.advanceTime(1_000)
  const online = await report(stopped.authorizationVersion, 'online')
  assert.equal(online.statusCode, 200, online.body)
  assert.equal(online.json().status, 'disabled')
  const current = access.connections.list(owner.userId, owner.workspaceId, {}).items.find(row => row.id === connection.id)
  const resumed = change('enable', current.version)
  const older = { ...fixture.event(), authorizationVersion: resumed.authorizationVersion }
  assertProblem(await fixture.request('POST', eventPath, older), 422, 'SOURCE_UNVERIFIED')
  const oldConsume = `/bridge/v1/deliveries/${pending.json().deliveryId}/consume`
  assertProblem(await fixture.request('POST', oldConsume, {
    authorizationVersion: resumed.authorizationVersion, attemptId: randomUUID(),
  }), 409, 'AUTHORIZATION_CHANGED')

  const expiresAt = new Date(now + 2_000).toISOString()
  const fresh = { ...older, occurredAt: new Date(now + 1_000).toISOString(), replyContextExpiresAt: expiresAt }
  const intake = await fixture.request('POST', eventPath, fresh)
  assert.equal(intake.statusCode, 201, intake.body)
  fixture.advanceTime(1_000)
  const newConsume = `/bridge/v1/deliveries/${intake.json().deliveryId}/consume`
  assertProblem(await fixture.request('POST', newConsume, {
    authorizationVersion: resumed.authorizationVersion, attemptId: randomUUID(),
  }), 409, 'DELIVERY_NOT_PENDING')

  const expired = await report(resumed.authorizationVersion, 'expired')
  assert.equal(expired.statusCode, 200, expired.body)
  assert.equal(expired.json().status, 'expired')
  assertProblem(await report(resumed.authorizationVersion, 'online'), 409, 'AUTHORIZATION_CHANGED')
  assert.equal((await report(expired.json().authorizationVersion, 'online')).json().status, 'disabled')
})

test('发送者改绑后拒绝早于新授权的消息，新消息只归新映射成员', async t => {
  const fixture = await createBridgeFixture(t)
  await fixture.enableConnection()
  const { access, owner, database, connection } = fixture
  const queued = fixture.event()
  const replacement = createLocalAccount(database, {
    username: 'bridge-replacement-member', passwordHash: hashPassword('synthetic-bridge-replacement-only'),
  })
  access.workspaces.putMember(owner.userId, owner.workspaceId, replacement.userId, {
    expectedVersion: null, role: 'member', status: 'active', permissions: [],
  })
  const [sender] = access.conversations.listSenders(owner.userId, owner.workspaceId, connection.id, {}).items
  fixture.advanceTime(1_000)
  access.conversations.putSender(owner.userId, owner.workspaceId, connection.id, sender.senderRef, {
    expectedVersion: sender.version, memberUserId: replacement.userId,
  })

  const state = await fixture.request('GET', fixture.statePath())
  assert.equal(state.statusCode, 200, state.body)
  const { authorizationVersion } = state.json()
  assertProblem(await fixture.request('POST', eventPath, { ...queued, authorizationVersion }), 422, 'SOURCE_UNVERIFIED')
  const fresh = await fixture.request('POST', eventPath, { ...fixture.event(), authorizationVersion,
    occurredAt: new Date(now + 1_000).toISOString() })
  assert.equal(fresh.statusCode, 201, fresh.body)
  const { messageId } = fresh.json()
  assert.equal(access.messages.get(replacement.userId, owner.workspaceId, messageId).ownerUserId, replacement.userId)
  assert.throws(() => access.messages.get(owner.userId, owner.workspaceId, messageId), { code: 'NOT_FOUND' })
})

test('收件账本写入失败时回滚原文，重试可得到唯一收件回执', async t => {
  const fixture = await createBridgeFixture(t)
  await fixture.enableConnection()
  const { access, owner, database } = fixture
  const event = fixture.event()
  database.exec(`
    CREATE TEMP TRIGGER fail_test_bridge_receipt BEFORE INSERT ON bridge_events
    BEGIN SELECT RAISE(ABORT, 'synthetic receipt write failure'); END;
  `)
  try {
    assertProblem(await fixture.request('POST', eventPath, event), 500, 'INTERNAL_ERROR')
    assert.equal(access.messages.overview(owner.userId, owner.workspaceId).totalMessages, 0)
  } finally {
    database.exec('DROP TRIGGER temp.fail_test_bridge_receipt')
  }

  const stored = await fixture.request('POST', eventPath, event)
  assert.equal(stored.statusCode, 201, stored.body)
  const duplicate = await fixture.request('POST', eventPath, event)
  assert.equal(duplicate.statusCode, 200, duplicate.body)
  assert.equal(duplicate.json().messageId, stored.json().messageId)
  assert.equal(access.messages.overview(owner.userId, owner.workspaceId).totalMessages, 1)
})

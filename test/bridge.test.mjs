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
import { isWeChatAccountRegistered } from '../scripts/live-wechat-account.mjs'
import { createLiveWeChatRuntime } from '../scripts/live-wechat-runtime.mjs'
import { WECHAT_PLUGIN_VERSION } from '../server/bridge/wechat-transport.mjs'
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

async function createBridgeFixture(t, {
  port: fixturePort = port,
  includeWeb = false,
  writeWeComCredentials,
  channel = 'wecom',
} = {}) {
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

  async function adminRequest(method, url, body, additionalHeaders = {}) {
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
        ...additionalHeaders,
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    })
  }

  async function purgeWorkspace(workspaceId = owner.workspaceId) {
    const workspace = access.workspaces.get(owner.userId, workspaceId)
    const confirmation = await adminRequest('POST', '/api/v1/session/reauth', {
      workspaceId,
      purpose: 'data_purge',
      password: adminPassword,
    })
    assert.equal(confirmation.statusCode, 200, confirmation.body)

    const response = await adminRequest('POST', `/api/v1/workspaces/${workspaceId}/data-purges`, {
      scope: 'workspace',
      confirmName: workspace.name,
    }, {
      'x-workbench-confirmation': confirmation.json().confirmationToken,
      'idempotency-key': randomUUID(),
    })
    assert.equal(response.statusCode, 202, response.body)
    assert.equal(response.json().state, 'queued')
    assert.equal(access.data.processNext(), true)
    return access.data.getOperation(owner.userId, workspaceId, response.json().id)
  }

  function statePath(connectionId = connection.id) {
    return `/bridge/v1/connections/${connectionId}/state`
  }

  async function reportOnline({
    includeGroup = false,
    directConversationId = channel === 'wechat' ? 'synthetic-wechat-sender' : 'synthetic-direct-conversation',
    groupConversationId = 'synthetic-group-conversation',
    providerSenderId = channel === 'wechat' ? 'synthetic-wechat-sender' : 'synthetic-sender',
  } = {}) {
    const binding = await request('PUT', statePath(), {
      authorizationVersion: connection.authorizationVersion,
      gatewayVersion: 'synthetic-gateway-1',
      pluginVersion: channel === 'wechat' ? WECHAT_PLUGIN_VERSION : 'synthetic-wecom-1',
      providerAccountId: channel === 'wechat' ? 'synthetic-wechat-account' : 'synthetic-provider-account',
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
    channel,
    label: channel === 'wechat' ? '签名微信桥接测试连接' : '签名桥接测试连接',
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
  access = createAccessServices(database, {
    now: () => clock,
    bridgeKeys,
    ...(writeWeComCredentials ? { writeWeComCredentials } : {}),
  })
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
    access = createAccessServices(database, {
      now: () => clock,
      bridgeKeys,
      ...(writeWeComCredentials ? { writeWeComCredentials } : {}),
    })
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
    adminRequest,
    purgeWorkspace,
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
        ? 'synthetic-group-conversation'
        : channel === 'wechat' ? 'synthetic-wechat-sender' : 'synthetic-direct-conversation',
      mentionsBot = conversationType === 'group',
    } = {}) {
      return {
        version: 1,
        connectionId: connection.id,
        authorizationVersion: connection.authorizationVersion,
        providerAccountId: channel === 'wechat' ? 'synthetic-wechat-account' : 'synthetic-provider-account',
        providerConversationId,
        providerMessageId,
        providerSenderId: channel === 'wechat' ? 'synthetic-wechat-sender' : 'synthetic-sender',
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

async function openChannelConfiguration(connection) {
  await clickBrowserButtonText(connection, '配置')
  await waitForBrowserPage(connection, "location.hash === '#config/local'", '本地配置页签组')
  const clicked = await connection.evaluate(`(() => {
    const tab = Array.from(document.querySelectorAll('.interface-tabs button'))
      .find(button => button.textContent.trim() === '渠道连接')
    if (!tab) return false
    if (tab.getAttribute('aria-current') !== 'page') tab.click()
    return true
  })()`)
  assert.equal(clicked, true, '配置页签组包含渠道连接')
  await waitForBrowserPage(connection, "location.hash === '#config/channels'", '渠道连接页签')
}

async function createWeChatRuntimeDirectory(t, accountId = 'synthetic-wechat-account') {
  const clawDir = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-live-wechat-'))
  const accountDirectory = path.join(clawDir, 'openclaw-weixin', 'accounts')
  await mkdir(accountDirectory, { recursive: true })
  const credentialTime = Date.now()
  await writeFile(path.join(clawDir, 'openclaw-weixin', 'accounts.json'), JSON.stringify([accountId]), 'utf8')
  await writeFile(path.join(accountDirectory, `${accountId}.json`), JSON.stringify({
    baseUrl: 'https://ilinkai.weixin.qq.com',
    token: 'synthetic-wechat-token',
    userId: 'synthetic-wechat-sender',
    savedAt: new Date(credentialTime).toISOString(),
  }), { encoding: 'utf8', mode: 0o600 })
  await writeFile(path.join(accountDirectory, `${accountId}.sync.json`), JSON.stringify({
    get_updates_buf: 'synthetic-wechat-cursor-before',
  }), { encoding: 'utf8', mode: 0o600 })
  await writeFile(path.join(accountDirectory, `${accountId}.context-tokens.json`), JSON.stringify({
    'synthetic-wechat-sender': 'synthetic-scan-proof',
  }), { encoding: 'utf8', mode: 0o600 })
  t.after(async () => rm(clawDir, { recursive: true, force: true }))
  return { clawDir, credentialTime, accountId }
}

async function waitForRuntimeCondition(predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`等待微信运行时状态超时：${label}`)
}

function waitForTransportStop(signal, onStopped) {
  return new Promise((_, reject) => {
    const stop = () => {
      onStopped()
      reject(new DOMException('Aborted', 'AbortError'))
    }
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  })
}

function bridgeClientForFixture(fixture, options = {}) {
  return {
    async request(method, url, body) {
      if (method === 'PUT' && body?.observedState === 'revocation_confirmed'
          && options.failRevocationConfirmation?.()) {
        options.onConfirmationAttempt?.()
        throw Object.assign(new Error('synthetic workbench outage'), { status: 503 })
      }
      const response = await fixture.request(method, url, body)
      const data = response.json()
      if (response.statusCode >= 400) {
        throw Object.assign(new Error(data.detail ?? 'synthetic workbench request failed'), {
          status: response.statusCode,
          code: data.code,
        })
      }
      if (method === 'GET' && data.status === 'revoking') options.onRevokingRead?.()
      if (method === 'PUT' && body?.observedState === 'revocation_confirmed') options.onConfirmationAttempt?.()
      return { status: response.statusCode, data }
    },
  }
}

test('个人微信撤回先中断轮询，Gateway 冲突和确认短错后可恢复签名完成', async t => {
  const fixture = await createBridgeFixture(t, { channel: 'wechat' })
  const { clawDir, accountId } = await createWeChatRuntimeDirectory(t)
  let runtimeNow = Date.now() + 10_000
  fixture.setClock(runtimeNow)
  const enabled = await fixture.enableConnection()
  const ownershipCalls = []
  const runtimeEvents = []
  const operationOrder = []
  let ownership = 'exclusive'
  let failNextConfirmation = false
  let confirmationAttempts = 0
  let pollRequests = 0
  let pollIsWaiting = false
  let activeRuntime

  const runtime = createLiveWeChatRuntime({
    clawDir,
    gatewayVersion: 'synthetic-gateway-1',
    clientFor: () => bridgeClientForFixture(fixture, {
      failRevocationConfirmation() {
        if (!failNextConfirmation) return false
        failNextConfirmation = false
        return true
      },
      onConfirmationAttempt() {
        confirmationAttempts += 1
        operationOrder.push('confirmation-attempt')
      },
      onRevokingRead() { operationOrder.push('revoking-read') },
    }),
    getPluginVersion: () => WECHAT_PLUGIN_VERSION,
    async checkOwnership(selectedAccountId, allowMissingWeChat = false) {
      ownershipCalls.push({ selectedAccountId, allowMissingWeChat })
      return ownership
    },
    signal: new AbortController().signal,
    record(event) { runtimeEvents.push(event) },
    now: () => runtimeNow,
    async fetchImpl(input, init) {
      const url = new URL(input)
      assert.equal(url.origin, 'https://ilinkai.weixin.qq.com')
      assert.ok(url.pathname.endsWith('/ilink/bot/getupdates'))
      pollRequests += 1
      if (pollRequests === 1) {
        return new Response(JSON.stringify({
          ret: 0,
          msgs: [],
          get_updates_buf: 'synthetic-wechat-cursor-after',
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (pollRequests === 2) {
        pollIsWaiting = true
        return waitForTransportStop(init.signal, () => operationOrder.push('poll-stopped'))
      }
      throw new Error('微信撤回后不应重新发起轮询。')
    },
  })
  activeRuntime = runtime
  t.after(async () => activeRuntime?.stop())

  const initialTarget = {
    ...fixture.access.connections.list(fixture.owner.userId, fixture.owner.workspaceId, {}).items
      .find(item => item.id === fixture.connection.id),
    accountId,
  }
  await runtime.reconcile(initialTarget)
  await waitForRuntimeCondition(() => pollIsWaiting, '微信长轮询启动')
  assert.equal(pollRequests, 2)

  const current = fixture.access.connections.list(fixture.owner.userId, fixture.owner.workspaceId, {}).items
    .find(item => item.id === fixture.connection.id)
  const revokePath = `/api/v1/workspaces/${fixture.owner.workspaceId}/connections/${fixture.connection.id}`
  const revokedRequest = await fixture.adminRequest('PATCH', revokePath, {
    expectedVersion: current.version,
    action: 'revoke',
  })
  assert.equal(revokedRequest.statusCode, 202, revokedRequest.body)
  const revokingTarget = { ...revokedRequest.json(), accountId, revokeStartedAt: runtimeNow }

  const oldIngress = await fixture.request('POST', eventPath, {
    ...fixture.event('wechat-pre-revocation-version'),
    authorizationVersion: enabled.authorizationVersion,
  })
  assertProblem(oldIngress, 409, 'AUTHORIZATION_CHANGED')

  ownership = 'conflict'
  await runtime.reconcile(revokingTarget)
  const stoppedPollIndex = operationOrder.indexOf('poll-stopped')
  const readRevocationIndex = operationOrder.indexOf('revoking-read')
  assert.ok(stoppedPollIndex >= 0, 'the active iLink poll ends before revocation is checked')
  assert.ok(readRevocationIndex > stoppedPollIndex, 'revoking state is read after polling stops')
  assert.equal(confirmationAttempts, 0, 'a running Gateway poller prevents revocation confirmation')
  assert.equal(pollRequests, 2, 'the old account is not polled again')
  assert.equal(isWeChatAccountRegistered(clawDir, accountId), true)

  ownership = 'exclusive'
  failNextConfirmation = true
  runtimeNow += 10_000
  fixture.setClock(runtimeNow)
  await runtime.reconcile(revokingTarget)
  assert.equal(confirmationAttempts, 1)
  assert.equal(isWeChatAccountRegistered(clawDir, accountId), false,
    'local credentials are cleared before the transient confirmation failure')
  assert.equal(fixture.access.connections.list(fixture.owner.userId, fixture.owner.workspaceId, {}).items
    .find(item => item.id === fixture.connection.id).status, 'revoking')

  runtimeNow += 10_000
  fixture.setClock(runtimeNow)
  await runtime.reconcile(revokingTarget)
  assert.equal(confirmationAttempts, 2, 'recovery sends one confirmation after the failed attempt')
  assert.deepEqual(ownershipCalls.slice(-2), [
    { selectedAccountId: accountId, allowMissingWeChat: false },
    { selectedAccountId: accountId, allowMissingWeChat: true },
  ])
  assert.equal(pollRequests, 2)

  const finalState = await fixture.request('GET', fixture.statePath())
  assert.equal(finalState.statusCode, 200, finalState.body)
  assert.equal(finalState.json().status, 'revoked')
  assert.ok(runtimeEvents.some(event => event.action === 'gateway_revocation_confirmed'))

  runtimeNow += 10_000
  fixture.setClock(runtimeNow)
  await runtime.reconcile(revokingTarget)
  assert.equal(confirmationAttempts, 2, 'a confirmed revocation is never submitted a second time')
  assert.equal(pollRequests, 2)
})

test('个人微信 -14 将连接标为 expired，重启时不再用旧凭据轮询', async t => {
  const fixture = await createBridgeFixture(t, { channel: 'wechat' })
  const { clawDir, accountId } = await createWeChatRuntimeDirectory(t)
  const runtimeNow = Date.now() + 10_000
  fixture.setClock(runtimeNow)
  await fixture.enableConnection()
  let ownershipChecks = 0
  let pollRequests = 0
  let activeRuntime

  const createRuntime = () => createLiveWeChatRuntime({
    clawDir,
    gatewayVersion: 'synthetic-gateway-1',
    clientFor: () => bridgeClientForFixture(fixture),
    getPluginVersion: () => WECHAT_PLUGIN_VERSION,
    async checkOwnership(selectedAccountId) {
      assert.equal(selectedAccountId, accountId)
      ownershipChecks += 1
      return 'exclusive'
    },
    signal: new AbortController().signal,
    record() {},
    now: () => runtimeNow,
    async fetchImpl(input) {
      assert.ok(new URL(input).pathname.endsWith('/ilink/bot/getupdates'))
      pollRequests += 1
      return new Response('{"ret":-14}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })

  const runtime = createRuntime()
  activeRuntime = runtime
  t.after(async () => activeRuntime?.stop())
  const enabled = fixture.access.connections.list(fixture.owner.userId, fixture.owner.workspaceId, {}).items
    .find(item => item.id === fixture.connection.id)
  await runtime.reconcile({ ...enabled, accountId })

  await waitForRuntimeCondition(() => fixture.access.connections.list(
    fixture.owner.userId, fixture.owner.workspaceId, {},
  ).items.find(item => item.id === fixture.connection.id).status === 'expired', '陈旧令牌过期状态')
  assert.equal(pollRequests, 1, 'ret=-14 ends the poller without a retry')
  assert.equal(ownershipChecks, 1)

  await runtime.stop()
  const expiredView = fixture.access.connections.list(fixture.owner.userId, fixture.owner.workspaceId, {}).items
    .find(item => item.id === fixture.connection.id)
  const updatedAt = fixture.database.prepare('SELECT updated_at FROM connections WHERE id = ?')
    .get(fixture.connection.id).updated_at
  const restartedRuntime = createRuntime()
  activeRuntime = restartedRuntime
  await restartedRuntime.reconcile({ ...expiredView, accountId, updatedAt })
  assert.equal(ownershipChecks, 1, 'an expired account is not revalidated with its old token after restart')
  assert.equal(pollRequests, 1, 'restart does not create another iLink poller')
  await restartedRuntime.stop()
  activeRuntime = undefined
})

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
  await fixture.enableConnection({ includeGroup: true })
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
  await waitForBrowserPage(connection, "document.querySelector('.workspace-menu-trigger') !== null", '管理员工作区菜单')
  await openChannelConfiguration(connection)
  await waitForBrowserPage(connection,
    "document.querySelector('.channels-page .channel-grid[aria-busy=\"false\"] [data-channel=\"wecom\"]') !== null",
    '渠道连接列表')

  const initialState = await connection.evaluate(`(() => {
    const card = document.querySelector('.channel-card[data-channel="wecom"]')
    return {
      text: card?.innerText || '',
      currentRows: card?.querySelectorAll('.channel-session-row[data-current=true]').length,
      disableButton: Array.from(card?.querySelectorAll('button') || [])
        .some(button => button.textContent.includes('停用连接')),
    }
  })()`)
  assert.match(initialState.text, /可用/u)
  assert.doesNotMatch(initialState.text, /待绑定/u)
  assert.doesNotMatch(initialState.text, /先前撤回的企微连接/u)
  assert.equal(initialState.currentRows, 1)
  assert.equal(initialState.disableButton, true, '已绑定连接可停用')
  assert.equal(await connection.evaluate(`(() => {
    const menu = document.querySelector('[data-channel="wecom"] .channel-session-row[data-current=true] details')
    if (!menu) return false
    menu.querySelector('summary').click()
    return menu.innerText.includes('停用连接') && menu.innerText.includes('撤回鉴权')
  })()`), true, '已绑定连接的管理菜单提供停用与撤回鉴权')
  await clickBrowserButtonText(connection, '停用连接')
  await waitForBrowserPage(connection,
    "document.querySelector('.channel-grid[aria-busy=\"false\"] [data-channel=\"wecom\"]')?.innerText.includes('已停用')",
    '已绑定连接停用')
  const disabledConnection = fixture.access.connections.list(userId, workspaceId, {}).items
    .find(item => item.id === fixture.connection.id)
  assert.ok(disabledConnection)
  const onlineAfterDisable = await fixture.request('PUT', fixture.statePath(fixture.connection.id), {
    authorizationVersion: disabledConnection.authorizationVersion,
    gatewayVersion: 'synthetic-gateway-1',
    pluginVersion: 'synthetic-wecom-1',
    providerAccountId: 'synthetic-provider-account',
    observedState: 'online',
    capabilities: {
      intake: 'available', query: 'available', reply: 'available',
      group: 'available', media: 'unavailable', proactive: 'unavailable',
    },
    conversations: [
      { providerConversationId: 'synthetic-direct-conversation', type: 'direct', displayName: '合成私聊', verifiedAt: timestamp },
      { providerConversationId: 'synthetic-group-conversation', type: 'group', displayName: '合成授权群', verifiedAt: timestamp },
    ],
    senders: [{ providerSenderId: 'synthetic-sender', displayName: '合成发送者', verifiedAt: timestamp }],
  })
  assert.equal(onlineAfterDisable.statusCode, 200, onlineAfterDisable.body)
  await connection.command('Page.reload')
  await waitForBrowserPage(connection,
    "document.querySelector('.channel-grid[aria-busy=\"false\"] [data-channel=\"wecom\"]')?.innerText.includes('已停用')",
    'Gateway 使用停用后的授权版本重新报告在线')
  await clickBrowserButtonText(connection, '启用连接')
  await waitForBrowserPage(connection, 'document.querySelector("dialog[open] #confirm-connection-action") !== null', '启用确认弹窗')
  assert.equal(await connection.evaluate('document.querySelector("dialog[open] #confirm-connection-action")?.disabled'), false,
    'Gateway 在线且会话与发送者授权保留后确认启用可用')
  assert.equal(patchRequests.size, 1, '停用提交后、确认启用前尚无启用 PATCH')
  await clickBrowserButtonText(connection, '确认启用')
  await waitForBrowserPage(connection,
    "document.querySelector('.channel-card[data-channel=\"wecom\"]')?.innerText.includes('可查询')"
      + " && document.querySelector('.channel-card[data-channel=\"wecom\"]')?.innerText.includes('可收件')",
    '启用后连接展示收件与查询能力')
  assert.equal(patchRequests.size, 2, '页面只提交一次停用和一次启用 PATCH')
  const enabledPatch = [...patchRequests.values()].find(entry => JSON.parse(entry.request.postData).action === 'enable')
  assert.equal(enabledPatch.status, 200, '服务端启用成功')
  assert.deepEqual(JSON.parse(enabledPatch.request.postData), {
    action: 'enable',
    expectedVersion: disabledConnection.version + 1,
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
  const revokeOptions = await connection.evaluate(`(() => ({
    clearChecked: document.querySelector('input[name="revoke-local-configuration"][value="clear"]')?.checked ?? false,
    keepText: document.querySelector('label:has(input[value="keep"])')?.innerText || '',
    clearText: document.querySelector('label:has(input[value="clear"])')?.innerText || '',
  }))()`)
  assert.equal(revokeOptions.clearChecked, true, '撤回默认选择清除本机凭据')
  assert.match(revokeOptions.keepText, /保留本机配置供重新登记/u)
  assert.match(revokeOptions.keepText, /同一工作区、同一账号和同一机器人/u)
  assert.match(revokeOptions.clearText, /同时清除本机机器人凭据/u)
  const revokeExpectedVersion = fixture.access.connections.list(userId, workspaceId, {}).items
    .find(item => item.id === fixture.connection.id).version
  assert.equal(await connection.evaluate(`(() => {
    const keep = document.querySelector('input[name="revoke-local-configuration"][value="keep"]')
    keep?.click()
    return keep?.checked === true
  })()`), true, '显式选择保留配置')
  await clickBrowserButtonText(connection, '确认撤回鉴权')
  await waitForBrowserPage(connection,
    "document.querySelector('.channel-card[data-channel=\"wecom\"]')?.innerText.includes('撤销中')",
    '已绑定连接显示等待 Gateway 确认撤回')
  const revokePatch = [...patchRequests.values()].find(entry => JSON.parse(entry.request.postData ?? '{}').action === 'revoke')
  assert.ok(revokePatch)
  assert.equal(revokePatch.status, 202, '保留配置的撤回请求已受理')
  assert.deepEqual(JSON.parse(revokePatch.request.postData), {
    action: 'revoke',
    expectedVersion: revokeExpectedVersion,
    retainLocalConfiguration: true,
  })
  const revoking = fixture.access.connections.list(userId, workspaceId, {}).items.find(item => item.id === fixture.connection.id)
  assert.equal(revoking.retainLocalConfiguration, true, '连接撤回状态记录保留本机配置选择')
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

test('企微撤回后新登记自动完成绑定核验，且停用后等待新在线版本再启用', {
  timeout: 180_000,
  skip: process.env.MESSAGE_WORKBENCH_CHROME_E2E !== '1' || process.platform !== 'win32'
    ? '需在 Windows 设置 MESSAGE_WORKBENCH_CHROME_E2E=1 后运行隔离 Chrome 页面验收'
    : false,
}, async t => {
  const credentialWrites = []
  const fixture = await createBridgeFixture(t, {
    port: await reservePortNumber(),
    includeWeb: true,
    writeWeComCredentials: async credentials => {
      credentialWrites.push({ botId: credentials.botId, secret: credentials.secret })
    },
  })
  const { access, owner, database, connection: oldConnection } = fixture
  await fixture.enableConnection({ includeGroup: true })

  const oldConversations = access.conversations.listConversations(
    owner.userId, owner.workspaceId, oldConnection.id, {},
  ).items
  assert.deepEqual(oldConversations.map(row => row.type).sort(), ['direct', 'group'])
  const readConversationRows = connectionId => database.prepare(`
    SELECT id, provider_conversation_id AS providerConversationId, type,
      allow_intake AS allowIntake, allow_query AS allowQuery, allow_reply AS allowReply
    FROM conversation_access WHERE connection_id = ? ORDER BY provider_conversation_id
  `).all(connectionId)
  const readSenderRows = connectionId => database.prepare(`
    SELECT provider_sender_id AS providerSenderId, member_user_id AS memberUserId
    FROM sender_mappings WHERE connection_id = ? ORDER BY provider_sender_id
  `).all(connectionId).map(row => ({
    providerSenderId: row.providerSenderId,
    memberUserId: row.memberUserId,
  }))
  const oldPermissionViews = oldConversations.map(({ id, type, allowIntake, allowQuery, allowReply }) => ({
    id, type, allowIntake, allowQuery, allowReply,
  }))
  const oldConversationRows = readConversationRows(oldConnection.id)
  for (const index of [1, 2]) {
    const ingress = await fixture.request('POST', eventPath, fixture.event(
      `synthetic-old-session-${index}`,
      `保留的旧私聊历史 ${index}`,
    ))
    assert.equal(ingress.statusCode, 201, ingress.body)
  }
  const oldMessageCount = database.prepare(
    'SELECT count(*) AS total FROM raw_messages WHERE connection_id = ?',
  ).get(oldConnection.id).total
  assert.equal(oldMessageCount, 2)
  const wechatBefore = access.connections.list(owner.userId, owner.workspaceId, {}).items
    .find(item => item.id === fixture.outsideConnection.id)
  assert.ok(wechatBefore)

  const baseUrl = await fixture.listen()
  const browser = await launchHeadlessChromePage(baseUrl)
  fixture.setBrowser(browser)
  const { connection: page } = browser
  const workspaceConnectionsPath = `/api/v1/workspaces/${owner.workspaceId}/connections`
  const pageRequests = new Map()
  page.on('Network.requestWillBeSent', event => {
    const requestUrl = new URL(event.request.url)
    if (!requestUrl.pathname.startsWith(workspaceConnectionsPath)) return
    pageRequests.set(event.requestId, {
      method: event.request.method,
      path: requestUrl.pathname,
      postData: event.request.postData ?? null,
      status: null,
    })
  })
  page.on('Network.responseReceived', event => {
    const request = pageRequests.get(event.requestId)
    if (request) request.status = event.response.status
  })

  async function eventually(read, label, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs
    let value
    while (Date.now() < deadline) {
      value = await read()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(`等待失败：${label}。last=${JSON.stringify(value)}`)
  }

  async function listConnections() {
    const response = await fixture.adminRequest('GET', workspaceConnectionsPath)
    assert.equal(response.statusCode, 200, response.body)
    return response.json().items
  }

  const webConnectionPath = connectionId => `${workspaceConnectionsPath}/${encodeURIComponent(connectionId)}`
  const bridgeBindingPath = connectionId => `/bridge/v1/connections/${encodeURIComponent(connectionId)}/wecom-binding`
  const bindingCapabilities = {
    intake: 'available',
    query: 'available',
    reply: 'available',
    group: 'unavailable',
    media: 'unavailable',
    proactive: 'unavailable',
  }
  const fitsViewport = 'document.documentElement.scrollWidth <= window.innerWidth'

  await waitForBrowserPage(page, "document.querySelector('#login-username') !== null", '登录表单')
  await setBrowserInput(page, '#login-username', fixture.adminUsername)
  await setBrowserInput(page, '#login-password', fixture.adminPassword)
  await clickBrowserButtonText(page, '登录')
  await waitForBrowserPage(page, "document.querySelector('.workspace-menu-trigger') !== null", '管理员工作区菜单')
  await openChannelConfiguration(page)
  await waitForBrowserPage(page,
    "document.querySelector('.channel-grid[aria-busy=\"false\"] [data-channel=\"wecom\"]') !== null",
    '企微与个人微信连接卡片')
  await page.command('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
  })
  await waitForBrowserPage(page, 'window.innerWidth === 390', '390px 窄屏')
  assert.equal(await page.evaluate(fitsViewport), true, '流程开始前页面不横向溢出')

  const oldLatest = (await listConnections()).find(item => item.id === oldConnection.id)
  assert.equal(oldLatest.status, 'enabled')
  const oldAuthorizationVersion = oldLatest.authorizationVersion
  assert.equal(await page.evaluate(`(() => {
    const summary = document.querySelector('[data-channel="wecom"] .channel-session-row[data-current=true] details summary')
    if (!summary) return false
    summary.click()
    return true
  })()`), true)
  await clickBrowserButtonText(page, '撤回鉴权')
  await waitForBrowserPage(page, 'document.querySelector("dialog[open] #confirm-connection-action") !== null', '撤回确认弹窗')
  assert.equal(await page.evaluate(`document.querySelector('input[name="revoke-local-configuration"][value="clear"]')?.checked`), true,
    '默认撤回选择清除配置')
  await clickBrowserButtonText(page, '确认撤回鉴权')
  await waitForBrowserPage(page,
    "document.querySelector('.channel-card[data-channel=\"wecom\"]')?.innerText.includes('撤销中')",
    '撤回请求已受理')
  const fullClearRevoke = await eventually(() => [...pageRequests.values()].find(request =>
    request.method === 'PATCH' && request.path === webConnectionPath(oldConnection.id)
      && JSON.parse(request.postData ?? '{}').action === 'revoke' && request.status === 202),
  '默认清除选项按原撤回请求提交')
  assert.deepEqual(JSON.parse(fullClearRevoke.postData), {
    action: 'revoke',
    expectedVersion: oldLatest.version,
  })
  const revoking = (await listConnections()).find(item => item.id === oldConnection.id)
  assert.equal(revoking.status, 'revoking')
  const revokeConfirmation = await fixture.request('PUT', fixture.statePath(oldConnection.id), {
    authorizationVersion: revoking.authorizationVersion,
    providerAccountId: 'synthetic-provider-account',
    observedState: 'revocation_confirmed',
    gatewayVersion: 'synthetic-gateway-1',
    pluginVersion: 'synthetic-wecom-1',
    capabilities: {},
  })
  assert.equal(revokeConfirmation.statusCode, 200, revokeConfirmation.body)
  await waitForBrowserPage(page,
    "document.querySelector('.channel-grid[aria-busy=\"false\"] [data-channel=\"wecom\"]') !== null"
      + " && !document.querySelector('[data-channel=\"wecom\"] .channel-session-row')",
    '撤回确认后当前企微连接移除')

  const oldSignedStateBeforeScopeMove = await fixture.request('GET', fixture.statePath(oldConnection.id))
  assert.equal(oldSignedStateBeforeScopeMove.statusCode, 200, oldSignedStateBeforeScopeMove.body)
  assert.equal(oldSignedStateBeforeScopeMove.json().status, 'revoked')
  const staleOldReportBeforeScopeMove = await fixture.request('PUT', fixture.statePath(oldConnection.id), {
    authorizationVersion: oldAuthorizationVersion,
    gatewayVersion: 'synthetic-gateway-1',
    pluginVersion: 'synthetic-wecom-1',
    providerAccountId: 'synthetic-provider-account',
    observedState: 'online',
    capabilities: {},
  })
  assert.equal(staleOldReportBeforeScopeMove.statusCode, 409, staleOldReportBeforeScopeMove.body,
    'scope 切换前旧 ID 仅能读取已撤销状态，过期授权版本不能上报')

  await clickBrowserButtonText(page, '登记连接')
  await waitForBrowserPage(page,
    'document.querySelector("dialog[open] #confirm-connection-action") !== null',
    '单击登记即打开自动核验弹窗')
  const registration = await eventually(() => [...pageRequests.values()].find(request =>
    request.method === 'POST' && request.path === workspaceConnectionsPath && request.status === 201), '企微登记请求成功')
  assert.deepEqual(JSON.parse(registration.postData), {
    channel: 'wecom',
    label: '企业微信智能机器人',
  })
  const freshConnection = await eventually(async () => (await listConnections()).find(item =>
    item.channel === 'wecom' && item.id !== oldConnection.id && item.status !== 'revoked'), '取得新企微连接 ID')
  assert.notEqual(freshConnection.id, oldConnection.id, '重新登记生成独立的新连接 ID')
  assert.equal(freshConnection.status, 'binding_pending')
  const freshWebPath = webConnectionPath(freshConnection.id)
  const freshBindingPath = `${freshWebPath}/wecom-binding`
  const freshReadinessPath = `${freshWebPath}/readiness`
  await eventually(() => [...pageRequests.values()].find(request =>
    request.method === 'POST' && request.path === freshBindingPath && request.status >= 200 && request.status < 300),
  '登记后页面自动启动绑定核验')
  const registerDialog = await page.evaluate(`(() => {
    const dialog = document.querySelector('dialog[open]')
    const confirm = dialog?.querySelector('#confirm-connection-action')
    const wecomCard = document.querySelector('.channel-card[data-channel="wecom"]')
    const visibleActions = Array.from(dialog?.querySelectorAll('button') || [])
      .filter(button => button.getClientRects().length).map(button => button.textContent.trim())
    return {
      open: Boolean(dialog),
      confirmText: confirm?.textContent.trim() || '',
      confirmDisabled: confirm?.disabled ?? null,
      cardText: wecomCard?.innerText || '',
      dialogText: dialog?.innerText || '',
      visibleActions,
    }
  })()`)
  assert.equal(registerDialog.open, true)
  assert.equal(registerDialog.confirmText, '确认授权')
  assert.equal(registerDialog.confirmDisabled, true, '全部自动核验通过前不能授权')
  assert.doesNotMatch(registerDialog.cardText, /待绑定/u, '登记核验过程中不把连接留在可见待绑定状态')
  assert.doesNotMatch(registerDialog.dialogText, /开始核验|开始绑定|确认登记|继续/u, '绑定核验不需要手动开始或确认登记')
  assert.equal(registerDialog.visibleActions.filter(label => label === '确认授权').length, 1,
    '核验弹窗只有一个最终授权动作')
  assert.equal(await page.evaluate(fitsViewport), true, '待核验弹窗没有窄屏横向溢出')
  const dialogBounds = await page.evaluate(`(() => {
    const dialog = document.querySelector('dialog[open]')
    const confirm = dialog?.querySelector('#confirm-connection-action')
    const bounds = dialog?.getBoundingClientRect()
    const actionBounds = confirm?.getBoundingClientRect()
    return {
      dialogInside: Boolean(bounds && bounds.left >= 0 && bounds.right <= innerWidth),
      actionVisible: Boolean(actionBounds && actionBounds.height > 0),
    }
  })()`)
  assert.deepEqual(dialogBounds, { dialogInside: true, actionVisible: true }, '窄屏核验弹窗与确认入口可见可操作')

  const initialReadiness = await fixture.adminRequest('GET', freshReadinessPath)
  assert.equal(initialReadiness.statusCode, 200, initialReadiness.body)
  assert.equal(initialReadiness.json().gatewayOnline, false)
  assert.equal(initialReadiness.json().canEnable, false)

  const signedBinding = await eventually(async () => {
    const response = await fixture.request('GET', bridgeBindingPath(freshConnection.id))
    return response.statusCode === 200 ? response : null
  }, '新 ID 自动获得 Gateway 签名路由范围')
  const oldSignedStateAfterScopeMove = await fixture.request('GET', fixture.statePath(oldConnection.id))
  assert.equal(oldSignedStateAfterScopeMove.statusCode, 404, oldSignedStateAfterScopeMove.body)
  const oldReportAfterScopeMove = await fixture.request('PUT', fixture.statePath(oldConnection.id), {
    authorizationVersion: revoking.authorizationVersion,
    gatewayVersion: 'synthetic-gateway-1',
    pluginVersion: 'synthetic-wecom-1',
    providerAccountId: 'synthetic-provider-account',
    observedState: 'online',
    capabilities: {},
  })
  assert.equal(oldReportAfterScopeMove.statusCode, 404, oldReportAfterScopeMove.body,
    'scope 切换后旧 ID 的签名 GET/PUT 均为 404')
  const initialBindingVersion = signedBinding.json().authorizationVersion
  assert.ok(Number.isSafeInteger(initialBindingVersion) && initialBindingVersion > 0)
  const awaitingCredentials = await fixture.request('PUT', bridgeBindingPath(freshConnection.id), {
    authorizationVersion: initialBindingVersion,
    state: 'awaiting_credentials',
  })
  assert.equal(awaitingCredentials.statusCode, 200, awaitingCredentials.body)
  assert.equal(awaitingCredentials.json().phase, 'awaiting_credentials')
  const awaitingCredentialView = await fixture.adminRequest('GET', freshBindingPath)
  assert.equal(awaitingCredentialView.statusCode, 200, awaitingCredentialView.body)
  assert.equal(awaitingCredentialView.json().canConfigureCredentials, true,
    '完整清理后的同一机器人由本机管理员在绑定窗口录入凭据')
  await waitForBrowserPage(page,
    "document.querySelector('#wecom-bot-id') !== null && document.querySelector('#wecom-bot-secret') !== null",
    '本机企微凭据表单显示')

  await page.command('Emulation.setDeviceMetricsOverride', {
    width: 1365, height: 900, deviceScaleFactor: 1, mobile: false,
  })
  await waitForBrowserPage(page, 'window.innerWidth === 1365', '1365px 桌面视口')
  assert.equal(await page.evaluate(fitsViewport), true, '1365px 凭据表单没有横向溢出')
  const desktopCredentialForm = await page.evaluate(`(() => {
    const form = document.querySelector('.wecom-credentials')
    const botId = form?.querySelector('#wecom-bot-id')
    const secret = form?.querySelector('#wecom-bot-secret')
    const label = secret?.closest('label')
    const formStyle = form && getComputedStyle(form)
    const labelStyle = label && getComputedStyle(label)
    return {
      form: Boolean(form),
      secretType: secret?.type || '',
      padding: formStyle?.padding || '',
      borderRadius: formStyle?.borderRadius || '',
      labelGap: labelStyle?.gap || '',
      labelWeight: labelStyle?.fontWeight || '',
      botLabel: botId?.closest('label')?.innerText.trim() || '',
      secretLabel: label?.innerText.trim() || '',
    }
  })()`)
  assert.deepEqual(desktopCredentialForm, {
    form: true,
    secretType: 'password',
    padding: '14px',
    borderRadius: '8px',
    labelGap: '5px',
    labelWeight: '650',
    botLabel: 'Bot ID',
    secretLabel: 'Secret',
  }, '1365px 凭据录入项及密码遮罩符合已确认原型')
  await page.command('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 1, mobile: true,
  })
  await waitForBrowserPage(page, 'window.innerWidth === 390', '390px 窄屏凭据录入')
  assert.equal(await page.evaluate(fitsViewport), true, '390px 凭据表单没有横向溢出')
  const narrowCredentialForm = await page.evaluate(`(() => {
    const form = document.querySelector('.wecom-credentials')
    const rect = form?.getBoundingClientRect()
    return { present: Boolean(form && rect), inside: Boolean(rect && rect.left >= 0 && rect.right <= innerWidth) }
  })()`)
  assert.deepEqual(narrowCredentialForm, { present: true, inside: true }, '390px 凭据表单完整可见')

  const syntheticBotId = 'synthetic-provider-account'
  const syntheticSecret = 'synthetic-secret-🧪'
  await setBrowserInput(page, '#wecom-bot-id', syntheticBotId)
  await setBrowserInput(page, '#wecom-bot-secret', syntheticSecret)
  assert.equal(await page.evaluate(`(() => {
    const secret = document.querySelector('#wecom-bot-secret')
    return secret?.type === 'password' && secret.value === ${JSON.stringify(syntheticSecret)}
      && !document.querySelector('dialog[open]')?.innerText.includes(${JSON.stringify(syntheticSecret)})
  })()`), true, '仅表单密码框持有合成 Secret，正文保持遮罩')
  await clickBrowserButtonText(page, '保存配置')
  const credentialSaveRequest = await eventually(() => [...pageRequests.values()].find(request =>
    request.method === 'POST' && request.path === `${freshBindingPath}/credentials`
      && request.status === 200), '工作台提交本机企微凭据')
  assert.deepEqual(JSON.parse(credentialSaveRequest.postData), {
    expectedVersion: awaitingCredentialView.json().connection.version,
    botId: syntheticBotId,
    secret: syntheticSecret,
  }, '仅按当前核验版本提交用户明确输入的凭据')
  assert.deepEqual(credentialWrites, [{ botId: syntheticBotId, secret: syntheticSecret }],
    '合成配置写入器仅收到本测试构造的 Bot ID 和 Secret')
  await waitForBrowserPage(page,
    "document.querySelector('#wecom-bot-id') === null && document.querySelector('#wecom-bot-secret') === null",
    '保存完成后同步清除凭据输入框')
  const savedBinding = await fixture.adminRequest('GET', freshBindingPath)
  assert.equal(savedBinding.statusCode, 200, savedBinding.body)
  assert.equal(savedBinding.json().phase, 'connecting', '保存后等待实时桥接读取新配置')
  assert.equal(savedBinding.json().canConfigureCredentials, undefined,
    '保存成功且桥接仍在连接时不重复显示录入表单')
  assert.equal(database.prepare('SELECT provider_account_id FROM connections WHERE id = ?')
    .get(freshConnection.id).provider_account_id, syntheticBotId)
  assert.equal(savedBinding.json().connection.version, awaitingCredentialView.json().connection.version + 1,
    '凭据写入为后续桥接建立新的并发版本')

  const onlineReport = await fixture.request('PUT', bridgeBindingPath(freshConnection.id), {
    authorizationVersion: initialBindingVersion,
    state: 'online',
    providerAccountId: 'synthetic-provider-account',
    gatewayVersion: 'synthetic-gateway-2',
    pluginVersion: 'synthetic-wecom-2',
    capabilities: bindingCapabilities,
  })
  assert.equal(onlineReport.statusCode, 200, onlineReport.body)
  const afterGateway = await fixture.adminRequest('GET', freshBindingPath)
  assert.equal(afterGateway.statusCode, 200, afterGateway.body)
  assert.equal(afterGateway.json().checks.configured, true)
  assert.equal(afterGateway.json().checks.gatewayOnline, true)
  assert.equal(afterGateway.json().checks.directVerified, false)
  const gatewayStateAfterOnline = await fixture.request('GET', bridgeBindingPath(freshConnection.id))
  assert.equal(gatewayStateAfterOnline.statusCode, 200, gatewayStateAfterOnline.body)
  const challengeCode = gatewayStateAfterOnline.json().challenge?.code
  assert.equal(typeof challengeCode, 'string')
  assert.ok(challengeCode.startsWith('WB-'), '使用正式绑定协议生成的高熵核验码')
  assert.equal(afterGateway.json().challenge?.code, challengeCode, '工作台和 Gateway 持有相同核验码')
  const proofVersion = gatewayStateAfterOnline.json().authorizationVersion
  await waitForBrowserPage(page,
    `document.querySelector('#wecom-binding-challenge')?.textContent.includes(${JSON.stringify(challengeCode)})`,
    '核验码显示在登记弹窗')
  assert.equal(await page.evaluate('document.querySelector("#confirm-connection-action")?.disabled'), true,
    '缺少本人私聊核验时仍不能授权')

  const privateConversationId = 'synthetic-rebind-self'
  const proof = await fixture.request('POST', `${bridgeBindingPath(freshConnection.id)}/proof`, {
    authorizationVersion: proofVersion,
    providerAccountId: 'synthetic-provider-account',
    providerSenderId: privateConversationId,
    providerConversationId: privateConversationId,
    providerMessageId: 'synthetic-rebind-proof-message',
    challengeCode,
  })
  assert.equal(proof.statusCode, 200, proof.body)
  const afterProof = await fixture.adminRequest('GET', freshBindingPath)
  assert.equal(afterProof.statusCode, 200, afterProof.body)
  assert.equal(afterProof.json().phase, 'ready')
  assert.equal(afterProof.json().checks.configured, true)
  assert.equal(afterProof.json().checks.gatewayOnline, true)
  assert.equal(afterProof.json().checks.directVerified, true)
  assert.ok(afterProof.json().verifiedSender)
  const readyReadiness = await fixture.adminRequest('GET', freshReadinessPath)
  assert.equal(readyReadiness.statusCode, 200, readyReadiness.body)
  await waitForBrowserPage(page,
    'document.querySelector("#confirm-connection-action")?.disabled === false',
    '本机配置、在线状态和本人私聊映射均核验通过')
  assert.equal(await page.evaluate(fitsViewport), true, '核验完成弹窗没有窄屏横向溢出')
  assert.equal(await page.evaluate('document.querySelector("#confirm-connection-action")?.textContent.trim()'),
    '确认授权')

  const beforeAuthorize = (await listConnections()).find(item => item.id === freshConnection.id)
  await clickBrowserButtonText(page, '确认授权')
  await waitForBrowserPage(page,
    "!document.querySelector('dialog[open]')"
      + " && document.querySelector('.channel-card[data-channel=\"wecom\"]')?.innerText.includes('可用')",
    '单击确认授权后连接直接启用')
  const authorizeRequests = [...pageRequests.values()].filter(request =>
    request.method === 'POST' && request.path === `${freshBindingPath}/authorize`)
  assert.equal(authorizeRequests.length, 1, '最终授权只提交一次')
  assert.equal(authorizeRequests[0].status, 200)
  assert.deepEqual(JSON.parse(authorizeRequests[0].postData), { expectedVersion: beforeAuthorize.version })
  assert.equal([...pageRequests.values()].filter(request =>
    request.method === 'PATCH' && request.path === `${freshWebPath}`
      && JSON.parse(request.postData ?? '{}').action === 'enable').length, 0,
  '确认授权一次提交即启用，不再额外请求普通启用')

  let authorizedConnection = (await listConnections()).find(item => item.id === freshConnection.id)
  assert.equal(authorizedConnection.status, 'enabled')
  const enabledHeartbeat = await fixture.request('PUT', fixture.statePath(freshConnection.id), {
    authorizationVersion: authorizedConnection.authorizationVersion,
    gatewayVersion: 'synthetic-gateway-2',
    pluginVersion: 'synthetic-wecom-2',
    providerAccountId: 'synthetic-provider-account',
    observedState: 'online',
    capabilities: bindingCapabilities,
  })
  assert.equal(enabledHeartbeat.statusCode, 200, enabledHeartbeat.body)
  authorizedConnection = (await listConnections()).find(item => item.id === freshConnection.id)
  const authorizedReadiness = await fixture.adminRequest('GET', freshReadinessPath)
  assert.equal(authorizedReadiness.statusCode, 200, authorizedReadiness.body)
  assert.equal(authorizedReadiness.json().gatewayOnline, true)
  assert.equal(authorizedReadiness.json().intakeAuthorized, true)
  assert.equal(authorizedReadiness.json().senderMapped, true)
  await waitForBrowserPage(page,
    "document.querySelector('.channel-grid[aria-busy=\"false\"] [data-channel=\"wecom\"]')?.innerText.includes('可用')",
    '确认授权后的企微连接列表完成读取')
  const settledConnectionListReads = [...pageRequests.values()].filter(request =>
    request.method === 'GET' && request.path === workspaceConnectionsPath && request.status === 200).length
  const renderedVersion = authorizedConnection.version
  const changedCapabilities = { ...bindingCapabilities, media: 'conditional' }
  const gatewayReferenceRefresh = await fixture.request('PUT', fixture.statePath(freshConnection.id), {
    authorizationVersion: authorizedConnection.authorizationVersion,
    gatewayVersion: 'synthetic-gateway-2',
    pluginVersion: 'synthetic-wecom-2',
    providerAccountId: 'synthetic-provider-account',
    observedState: 'online',
    capabilities: changedCapabilities,
  })
  assert.equal(gatewayReferenceRefresh.statusCode, 200, gatewayReferenceRefresh.body)
  authorizedConnection = (await listConnections()).find(item => item.id === freshConnection.id)
  assert.equal(authorizedConnection.status, 'enabled', '可选能力变化不会停用仍可收件的连接')
  assert.ok(authorizedConnection.version > renderedVersion, '签名 Gateway 状态变化会更新连接版本')
  assert.ok(authorizedConnection.authorizationVersion > enabledHeartbeat.json().authorizationVersion,
    '签名 Gateway 状态变化使用新授权版本')
  assert.equal([...pageRequests.values()].filter(request =>
    request.method === 'GET' && request.path === workspaceConnectionsPath && request.status === 200).length,
  settledConnectionListReads, '签名状态变化后浏览器仍保留已渲染的旧版本，没有先刷新连接列表')
  const enabledAuthorizationVersion = authorizedConnection.authorizationVersion
  const newConversations = () => access.conversations.listConversations(
    owner.userId, owner.workspaceId, freshConnection.id, {},
  ).items
  const newSenders = () => access.conversations.listSenders(
    owner.userId, owner.workspaceId, freshConnection.id, {},
  ).items
  const newConversationState = () => newConversations().map(({ id, type, allowIntake, allowQuery, allowReply }) => ({
    id, type, allowIntake, allowQuery, allowReply,
  }))
  const newSenderState = () => newSenders().map(({ senderRef, memberUserId }) => ({ senderRef, memberUserId }))
  const authorizedPermissions = newConversationState()
  assert.equal(authorizedPermissions.length, 1, '新连接只登记核验过的一个私聊会话')
  assert.equal(authorizedPermissions[0].type, 'direct')
  assert.equal(authorizedPermissions[0].allowIntake, true, '本人私聊授权已开启收件')
  assert.equal(authorizedPermissions[0].allowQuery, true, '本人私聊授权已开启查询')
  assert.equal(authorizedPermissions[0].allowReply, true, '本人私聊授权已开启回复')
  assert.deepEqual(readConversationRows(freshConnection.id).map(({ providerConversationId, type }) => ({ providerConversationId, type })), [
    { providerConversationId: privateConversationId, type: 'direct' },
  ], '新连接只继承本次核验的本人私聊，不带旧群聊 ID')
  const authorizedSenderState = newSenderState()
  assert.equal(authorizedSenderState.length, 1)
  assert.equal(authorizedSenderState[0].memberUserId, owner.userId, '核验的本人发送者映射到当前管理员账号')
  assert.deepEqual(readSenderRows(freshConnection.id), [{ providerSenderId: privateConversationId, memberUserId: owner.userId }],
    '本人发送者平台标识与私聊会话一致')
  assert.deepEqual(oldPermissionViews, access.conversations.listConversations(
    owner.userId, owner.workspaceId, oldConnection.id, {},
  ).items.map(({ id, type, allowIntake, allowQuery, allowReply }) => ({
    id, type, allowIntake, allowQuery, allowReply,
  })), '旧连接会话 ACL 继续保留')
  assert.deepEqual(oldConversationRows, readConversationRows(oldConnection.id), '旧连接平台会话标识及 ACL 历史继续保留')
  assert.equal(await page.evaluate(`(() => {
    const button = Array.from(document.querySelectorAll('[data-channel="wecom"] button'))
      .find(candidate => candidate.textContent.includes('停用连接'))
    return Boolean(button && !button.disabled)
  })()`), true, '连接列表已读取后停用操作可用')

  assert.equal(await page.evaluate(`(() => {
    const summary = document.querySelector('[data-channel="wecom"] .channel-session-row[data-current=true] details summary')
    if (!summary) return false
    summary.click()
    return true
  })()`), true)
  await clickBrowserButtonText(page, '停用连接')
  await waitForBrowserPage(page,
    "document.querySelector('.channel-grid[aria-busy=\"false\"] [data-channel=\"wecom\"]')?.innerText.includes('已停用')",
    '已绑定的新企微连接停用')
  const disableRequests = [...pageRequests.values()].filter(request =>
    request.method === 'PATCH' && request.path === freshWebPath && JSON.parse(request.postData ?? '{}').action === 'disable')
  assert.equal(disableRequests.length, 1, '一次停用动作只提交一个 PATCH')
  const disableRequest = disableRequests[0]
  assert.ok(disableRequest)
  assert.equal(disableRequest.status, 200, '一次停用请求使用最新 Gateway 连接版本成功')
  assert.deepEqual(JSON.parse(disableRequest.postData), {
    action: 'disable',
    expectedVersion: authorizedConnection.version,
  })
  const disableRequestIndex = [...pageRequests.values()].indexOf(disableRequest)
  const readinessReads = [...pageRequests.values()].slice(0, disableRequestIndex).filter(request =>
    request.method === 'GET' && request.path === freshReadinessPath && request.status === 200)
  assert.equal(readinessReads.length, 1, '停用 PATCH 前只读取一次同一连接的最新状态')
  authorizedConnection = (await listConnections()).find(item => item.id === freshConnection.id)
  assert.equal(authorizedConnection.status, 'disabled')
  const readyToReenable = await fixture.adminRequest('GET', freshReadinessPath)
  assert.equal(readyToReenable.statusCode, 200, readyToReenable.body)
  assert.equal(readyToReenable.json().gatewayOnline, false)
  assert.equal(readyToReenable.json().canEnable, false)

  await clickBrowserButtonText(page, '启用连接')
  await waitForBrowserPage(page, 'document.querySelector("dialog[open] #confirm-connection-action") !== null', '重新启用弹窗')
  await waitForBrowserPage(page, 'document.querySelector("#confirm-connection-action")?.disabled === true',
    'Gateway 尚未重新在线时确认启用禁用')
  assert.equal(await page.evaluate(fitsViewport), true, '窄屏重新启用弹窗没有横向溢出')
  const signedStateAfterDisable = await fixture.request('GET', fixture.statePath(freshConnection.id))
  assert.equal(signedStateAfterDisable.statusCode, 200, signedStateAfterDisable.body)
  const currentAuthorizationVersion = signedStateAfterDisable.json().authorizationVersion
  assert.ok(currentAuthorizationVersion > enabledAuthorizationVersion,
    '停用使上一授权版本失效')
  const onlineBody = {
    observedState: 'online',
    providerAccountId: 'synthetic-provider-account',
    gatewayVersion: 'synthetic-gateway-2',
    pluginVersion: 'synthetic-wecom-2',
    capabilities: changedCapabilities,
  }
  const staleOnline = await fixture.request('PUT', fixture.statePath(freshConnection.id), {
    ...onlineBody,
    authorizationVersion: enabledAuthorizationVersion,
  })
  assert.equal(staleOnline.statusCode, 409, staleOnline.body, '停用前旧授权版本的在线报告被拒绝')
  const currentOnline = await fixture.request('PUT', fixture.statePath(freshConnection.id), {
    ...onlineBody,
    authorizationVersion: currentAuthorizationVersion,
  })
  assert.equal(currentOnline.statusCode, 200, currentOnline.body)
  const readyAgain = await fixture.adminRequest('GET', freshReadinessPath)
  assert.equal(readyAgain.statusCode, 200, readyAgain.body)
  assert.equal(readyAgain.json().gatewayOnline, true)
  assert.equal(readyAgain.json().intakeAuthorized, true)
  assert.equal(readyAgain.json().senderMapped, true)
  assert.equal(readyAgain.json().canEnable, true)
  await waitForBrowserPage(page,
    'document.querySelector("#confirm-connection-action")?.disabled === false',
    '收到当前授权版本在线报告后确认启用点亮')
  await clickBrowserButtonText(page, '确认启用')
  await waitForBrowserPage(page,
    "!document.querySelector('dialog[open]')"
      + " && document.querySelector('.channel-card[data-channel=\"wecom\"]')?.innerText.includes('可用')",
    '当前授权版本在线并完成本人映射后重新启用')
  const reenablePatches = [...pageRequests.values()].filter(request =>
    request.method === 'PATCH' && request.path === freshWebPath)
  assert.equal(reenablePatches.length, 2, '新连接只经历一次停用和一次重新启用 PATCH')
  assert.deepEqual(reenablePatches.map(request => JSON.parse(request.postData).action), ['disable', 'enable'])
  assert.ok(reenablePatches.every(request => request.status === 200))
  assert.deepEqual(newConversationState(), authorizedPermissions, '重新启用保留同一私聊会话及原权限')
  assert.deepEqual(newSenderState(), authorizedSenderState, '重新启用保留原本人发送者映射')
  assert.equal(database.prepare('SELECT count(*) AS total FROM raw_messages WHERE connection_id = ?')
    .get(oldConnection.id).total, oldMessageCount, '新授权不会清除旧连接的消息历史')
  assert.equal((await listConnections()).find(item => item.id === oldConnection.id).status, 'revoked')
  const wechatAfter = (await listConnections()).find(item => item.id === fixture.outsideConnection.id)
  assert.deepEqual(
    [wechatAfter.status, wechatAfter.version, wechatAfter.authorizationVersion, wechatAfter.providerAccountId],
    [wechatBefore.status, wechatBefore.version, wechatBefore.authorizationVersion, wechatBefore.providerAccountId],
    '企微撤回、登记及启停不会改动个人微信连接',
  )

  assert.equal(await page.evaluate(`(() => {
    const summary = document.querySelector('[data-channel="wecom"] .channel-session-row[data-current=true] details summary')
    if (!summary) return false
    summary.click()
    return true
  })()`), true, '已完成本人核验的新连接仍可管理')
  await clickBrowserButtonText(page, '撤回鉴权')
  await waitForBrowserPage(page, 'document.querySelector("dialog[open] #confirm-connection-action") !== null', '保留配置的撤回确认弹窗')
  assert.equal(await page.evaluate(`document.querySelector('input[name="revoke-local-configuration"][value="clear"]')?.checked`), true,
    '再次撤回仍默认清除配置')
  assert.equal(await page.evaluate(`(() => {
    const keep = document.querySelector('input[name="revoke-local-configuration"][value="keep"]')
    keep?.click()
    return keep?.checked === true
  })()`), true, '同一机器人重登记流程显式保留凭据')
  const beforeKeepRevoke = (await listConnections()).find(item => item.id === freshConnection.id)
  await clickBrowserButtonText(page, '确认撤回鉴权')
  await waitForBrowserPage(page,
    "document.querySelector('.channel-card[data-channel=\"wecom\"]')?.innerText.includes('撤销中')",
    '保留本机配置的撤回已受理')
  const keepRevokeRequest = await eventually(() => [...pageRequests.values()].find(request =>
    request.method === 'PATCH' && request.path === freshWebPath
      && JSON.parse(request.postData ?? '{}').action === 'revoke' && request.status === 202),
  '保留配置选项提交')
  assert.deepEqual(JSON.parse(keepRevokeRequest.postData), {
    action: 'revoke',
    expectedVersion: beforeKeepRevoke.version,
    retainLocalConfiguration: true,
  })
  const keptRevocation = (await listConnections()).find(item => item.id === freshConnection.id)
  assert.equal(keptRevocation.retainLocalConfiguration, true)
  const keptRevocationConfirmation = await fixture.request('PUT', fixture.statePath(freshConnection.id), {
    authorizationVersion: keptRevocation.authorizationVersion,
    providerAccountId: 'synthetic-provider-account',
    observedState: 'revocation_confirmed',
    gatewayVersion: 'synthetic-gateway-2',
    pluginVersion: 'synthetic-wecom-2',
    capabilities: {},
  })
  assert.equal(keptRevocationConfirmation.statusCode, 200, keptRevocationConfirmation.body)
  await waitForBrowserPage(page,
    "document.querySelector('.channel-grid[aria-busy=\"false\"] [data-channel=\"wecom\"]') !== null"
      + " && !document.querySelector('[data-channel=\"wecom\"] .channel-session-row[data-current=true]')",
    '撤回确认后可登记同一机器人新连接')

  await clickBrowserButtonText(page, '登记连接')
  await waitForBrowserPage(page, 'document.querySelector("dialog[open] #confirm-connection-action") !== null', '同一机器人新连接自动开始核验')
  const reusedConnection = await eventually(async () => (await listConnections()).find(item =>
    item.channel === 'wecom' && item.id !== freshConnection.id && item.id !== oldConnection.id
      && item.status !== 'revoked'), '读取保留配置后的新连接')
  assert.equal(reusedConnection.status, 'binding_pending')
  const reusedWebPath = webConnectionPath(reusedConnection.id)
  const reusedBindingPath = `${reusedWebPath}/wecom-binding`
  const reusedBridgePath = bridgeBindingPath(reusedConnection.id)
  const reusedStart = await eventually(() => [...pageRequests.values()].find(request =>
    request.method === 'POST' && request.path === reusedBindingPath && request.status >= 200 && request.status < 300),
  '新连接绑定核验请求成功并加入签名范围')
  assert.ok(reusedStart)
  const reusedBridgeState = await eventually(async () => {
    const response = await fixture.request('GET', reusedBridgePath)
    return response.statusCode === 200 ? response : null
  }, '新连接签名范围已切换')
  const reusedOnline = await fixture.request('PUT', reusedBridgePath, {
    authorizationVersion: reusedBridgeState.json().authorizationVersion,
    state: 'online',
    providerAccountId: 'synthetic-provider-account',
    gatewayVersion: 'synthetic-gateway-3',
    pluginVersion: 'synthetic-wecom-3',
    capabilities: bindingCapabilities,
  })
  assert.equal(reusedOnline.statusCode, 200, reusedOnline.body)
  const reusedBinding = await fixture.adminRequest('GET', reusedBindingPath)
  assert.equal(reusedBinding.statusCode, 200, reusedBinding.body)
  assert.equal(reusedBinding.json().phase, 'ready')
  assert.equal(reusedBinding.json().checks.gatewayOnline, true)
  assert.equal(reusedBinding.json().checks.directVerified, true)
  assert.equal(reusedBinding.json().privateIdentityReused, true)
  assert.equal(reusedBinding.json().challenge, null)
  const reusedConversations = access.conversations.listConversations(
    owner.userId, owner.workspaceId, reusedConnection.id, {},
  ).items
  assert.equal(reusedConversations.length, 1)
  const reusedConversationRows = readConversationRows(reusedConnection.id)
  assert.equal(reusedConversationRows.length, 1)
  assert.equal(reusedConversationRows[0].providerConversationId, privateConversationId)
  assert.deepEqual([reusedConversations[0].allowIntake, reusedConversations[0].allowQuery, reusedConversations[0].allowReply],
    [false, false, false], '身份复用只预备本人私聊，不在授权前开放权限')
  const reusedSenders = access.conversations.listSenders(
    owner.userId, owner.workspaceId, reusedConnection.id, {},
  ).items
  assert.equal(reusedSenders.length, 1)
  assert.equal(reusedSenders[0].memberUserId, null, '授权前不创建发送者成员映射')
  assert.deepEqual(readSenderRows(reusedConnection.id), [{ providerSenderId: privateConversationId, memberUserId: null }])
  await waitForBrowserPage(page,
    'document.querySelector("#confirm-connection-action")?.disabled === false'
      + " && document.querySelector('.channel-enable-check-list[aria-label=\"企微绑定核验\"]')?.innerText.includes('已匹配此前核验的本人私聊')"
      + ' && !document.querySelector("#wecom-binding-challenge")',
    '绑定行显示自动匹配的本人私聊且无需再发送核验码')
  const reusedDialog = await page.evaluate(`(() => ({
    button: document.querySelector('#confirm-connection-action')?.textContent.trim() || '',
    checks: document.querySelector('.channel-enable-check-list[aria-label="企微绑定核验"]')?.innerText || '',
    hasChallenge: Boolean(document.querySelector('#wecom-binding-challenge')),
  }))()`)
  assert.equal(reusedDialog.button, '确认授权', '身份复用后用户只需点击确认授权')
  assert.match(reusedDialog.checks, /已匹配此前核验的本人私聊/u)
  assert.equal(reusedDialog.hasChallenge, false)
  const beforeReusedAuthorize = reusedBinding.json().connection
  await clickBrowserButtonText(page, '确认授权')
  await waitForBrowserPage(page,
    "!document.querySelector('dialog[open]')"
      + " && document.querySelector('.channel-card[data-channel=\"wecom\"]')?.innerText.includes('可用')",
    '确认授权后身份复用的新连接启用')
  const reusedAuthorizeRequests = [...pageRequests.values()].filter(request =>
    request.method === 'POST' && request.path === `${reusedBindingPath}/authorize`)
  assert.equal(reusedAuthorizeRequests.length, 1, '匹配后的确认只提交一次授权')
  assert.equal(reusedAuthorizeRequests[0].status, 200)
  assert.deepEqual(JSON.parse(reusedAuthorizeRequests[0].postData), { expectedVersion: beforeReusedAuthorize.version })
  const reusedAuthorizedConversations = access.conversations.listConversations(
    owner.userId, owner.workspaceId, reusedConnection.id, {},
  ).items
  assert.deepEqual([reusedAuthorizedConversations[0].allowIntake, reusedAuthorizedConversations[0].allowQuery,
    reusedAuthorizedConversations[0].allowReply], [true, true, true], '用户确认后才开放本人私聊权限')
  const reusedAuthorizedSenders = access.conversations.listSenders(
    owner.userId, owner.workspaceId, reusedConnection.id, {},
  ).items
  assert.equal(reusedAuthorizedSenders[0].memberUserId, owner.userId, '用户确认后发送者映射到当前账号')

  await clickBrowserButtonText(page, '查看授权历史（2 条）')
  await waitForBrowserPage(page, "document.querySelectorAll('.channel-revocation-record').length === 2", '两条企微授权记录均保留')
  const history = await page.evaluate("Array.from(document.querySelectorAll('.channel-revocation-record'), row => row.innerText).join(' ')")
  assert.match(history, /签名桥接测试连接/u)
  assert.equal(await page.evaluate(fitsViewport), true, '390px 接入记录没有横向溢出')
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

test('工作区清除后渠道原文和查询投递不可重放且隔离其他工作区', async t => {
  const fixture = await createBridgeFixture(t)
  await fixture.enableConnection({ includeGroup: true })
  const { access, owner } = fixture
  const originalWorkspace = owner.workspaceId

  const storedEvent = fixture.event('purged-channel-message', '这条渠道原文会被清除')
  const stored = await fixture.request('POST', eventPath, storedEvent)
  assert.equal(stored.statusCode, 201, stored.body)
  assert.equal(stored.json().disposition, 'stored')
  const group = access.conversations.listConversations(owner.userId, originalWorkspace, fixture.connection.id, {})
    .items.find(conversation => conversation.type === 'group')
  const reviewed = access.items.review(owner.userId, originalWorkspace, stored.json().messageId, randomUUID(), {
    decision: 'manual', expectedVersion: 1, item: { kind: 'todo', title: '合成清除核对事项', action: '核对群批准状态' },
  }).view
  const approval = access.disclosures.put(owner.userId, originalWorkspace, reviewed.id, group.id, {
    expectedVersion: null, contentVersion: reviewed.contentVersion, state: 'approved', summary: '合成群摘要',
  })
  assert.equal(approval.view.state, 'approved')

  const attemptedQueryEvent = fixture.event('purged-query-with-attempt', '今天待办')
  const attemptedQuery = await fixture.request('POST', eventPath, attemptedQueryEvent)
  assert.equal(attemptedQuery.statusCode, 202, attemptedQuery.body)
  assert.equal(attemptedQuery.json().disposition, 'query_registered')
  assert.ok(attemptedQuery.json().deliveryId)
  const oldAttemptId = randomUUID()
  const oldPermit = await fixture.request('POST',
    `/bridge/v1/deliveries/${attemptedQuery.json().deliveryId}/consume`, {
      authorizationVersion: fixture.connection.authorizationVersion,
      attemptId: oldAttemptId,
    })
  assert.equal(oldPermit.statusCode, 200, oldPermit.body)

  const pendingQueryEvent = fixture.event('purged-query-pending', '后续日程')
  const pendingQuery = await fixture.request('POST', eventPath, pendingQueryEvent)
  assert.equal(pendingQuery.statusCode, 202, pendingQuery.body)
  assert.ok(pendingQuery.json().deliveryId)

  const otherWorkspace = access.workspaces.create(owner.userId, randomUUID(), { name: '保留的另一工作区' }).view
  const otherReceipt = access.messages.submit(owner.userId, otherWorkspace.id, randomUUID(), {
    text: '另一工作区的原文保留。',
  })
  const purge = await fixture.purgeWorkspace(originalWorkspace)
  assert.equal(purge.state, 'succeeded')
  assert.equal(purge.result.counts.rawMessages, 1)
  assert.equal(purge.result.counts.disclosures, 1)
  assert.equal(purge.result.counts.inFlightDeliveries, 1)
  assert.equal(fixture.database.prepare('SELECT 1 FROM item_disclosures WHERE item_id = ?').get(reviewed.id), undefined)

  assertProblem(await fixture.request('POST', eventPath, storedEvent), 409, 'SOURCE_CLEARED')
  assertProblem(await fixture.request('POST', eventPath, attemptedQueryEvent), 409, 'SOURCE_CLEARED')
  assertProblem(await fixture.request('POST', eventPath, pendingQueryEvent), 409, 'SOURCE_CLEARED')

  assertProblem(await fixture.request('POST',
    `/bridge/v1/deliveries/${attemptedQuery.json().deliveryId}/consume`, {
      authorizationVersion: fixture.connection.authorizationVersion,
      attemptId: randomUUID(),
    }), 404, 'NOT_FOUND')
  assertProblem(await fixture.request('PUT',
    `/bridge/v1/deliveries/${attemptedQuery.json().deliveryId}/attempts/${oldAttemptId}`, {
      outcome: 'accepted',
      observedAt: timestamp,
      providerReceiptRef: 'late-synthetic-receipt',
    }), 404, 'NOT_FOUND')
  assertProblem(await fixture.request('POST',
    `/bridge/v1/deliveries/${pendingQuery.json().deliveryId}/consume`, {
      authorizationVersion: fixture.connection.authorizationVersion,
      attemptId: randomUUID(),
    }), 404, 'NOT_FOUND')

  const removedCounts = fixture.database.prepare(`
    SELECT
      (SELECT count(*) FROM raw_messages WHERE workspace_id = ?) AS raw_messages,
      (SELECT count(*) FROM bridge_events WHERE workspace_id = ?) AS bridge_events,
      (SELECT count(*) FROM bridge_deliveries d JOIN bridge_events e ON e.id = d.event_id
        WHERE e.workspace_id = ?) AS bridge_deliveries,
      (SELECT count(*) FROM bridge_delivery_attempts a JOIN bridge_deliveries d ON d.id = a.delivery_id
        JOIN bridge_events e ON e.id = d.event_id WHERE e.workspace_id = ?) AS bridge_attempts
  `).get(originalWorkspace, originalWorkspace, originalWorkspace, originalWorkspace)
  assert.deepEqual({ ...removedCounts }, {
    raw_messages: 0,
    bridge_events: 0,
    bridge_deliveries: 0,
    bridge_attempts: 0,
  })

  const retained = access.messages.get(owner.userId, otherWorkspace.id, otherReceipt.messageId)
  assert.equal(retained.text, '另一工作区的原文保留。')
})

test('本人单条消息删除会清理关联渠道回执并阻止同一来源重放', async t => {
  const fixture = await createBridgeFixture(t)
  await fixture.enableConnection()
  const { access, owner } = fixture
  const event = fixture.event('delete-channel-message', '仅用于单条删除回归的渠道原文')
  const stored = await fixture.request('POST', eventPath, event)
  assert.equal(stored.statusCode, 201, stored.body)
  assert.equal(stored.json().disposition, 'stored')
  assert.ok(stored.json().deliveryId)
  const deliveryAttemptId = randomUUID()
  const consumed = await fixture.request('POST', `/bridge/v1/deliveries/${stored.json().deliveryId}/consume`, {
    authorizationVersion: fixture.connection.authorizationVersion,
    attemptId: deliveryAttemptId,
  })
  assert.equal(consumed.statusCode, 200, consumed.body)

  const message = access.messages.get(owner.userId, owner.workspaceId, stored.json().messageId)
  const deleted = await fixture.adminRequest('DELETE',
    `/api/v1/workspaces/${owner.workspaceId}/messages/${message.id}`, {
      expectedVersion: message.version,
      expectedItemVersion: message.item?.version ?? null,
    })
  assert.equal(deleted.statusCode, 204, deleted.body)
  assert.equal(fixture.database.prepare('SELECT 1 FROM bridge_events WHERE id = ?').get(stored.json().eventId), undefined)
  assert.equal(fixture.database.prepare('SELECT 1 FROM bridge_deliveries WHERE event_id = ?').get(stored.json().eventId), undefined)
  assert.equal(fixture.database.prepare('SELECT 1 FROM bridge_delivery_attempts WHERE delivery_id = ? AND attempt_id = ?')
    .get(stored.json().deliveryId, deliveryAttemptId), undefined)
  assertProblem(await fixture.request('POST', eventPath, event), 409, 'SOURCE_CLEARED')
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

test('同一个企微连接断线重认证须显式重新启用，旧 req_id 不复用且撤回获确认', async t => {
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
  const revocationCalls = []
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
    revokeProvider: async ({ clearCredentials }) => {
      revocationCalls.push({ clearCredentials })
      clientRef.disconnect()
    },
    record: entry => logs.push(entry),
  })

  let clientRef
  class FakeWeComClient extends EventEmitter {
    constructor(options) {
      super()
      this.options = options
      this.replyCalls = []
      this.disconnectCalls = 0
    }

    connect() {}
    disconnect() {
      this.disconnectCalls++
    }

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

    const directFrame = messageFrame({
      chatType: 'single',
      chatId: senderId,
      messageId: directMessageId,
      requestId: 'probe-direct-req',
      content: '本人私聊合成原文',
    })
    clientRef.emit('message.text', directFrame)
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

    const readConnectionState = () => database.prepare(`
      SELECT status, gateway_state, version, authorization_version
      FROM connections WHERE id = ?
    `).get(fixture.connection.id)
    const storedSourceCount = () => database.prepare(`
      SELECT count(*) AS total FROM raw_messages WHERE connection_id = ?
    `).get(fixture.connection.id).total

    const beforeDisconnect = readConnectionState()
    clientRef.emit('disconnected', 'synthetic disconnect')
    await waitFor(() => {
      const current = readConnectionState()
      return current.gateway_state === 'offline' && current.status === 'disabled'
    }, '同一客户端断开后工作台登记离线并停用连接')

    const offline = readConnectionState()
    assert.ok(offline.version > beforeDisconnect.version, '离线状态写入数据库并增加连接版本')
    assert.ok(offline.authorization_version > beforeDisconnect.authorization_version,
      '离线状态变更会使旧授权版本失效')
    assert.equal(storedSourceCount(), 2)
    clientRef.emit('message.text', directFrame)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(clientRef.replyCalls.length, 2, '断开期间的旧 req_id 不会触发回复')
    assert.equal(storedSourceCount(), 2, '断开期间不会复用旧会话权限写入来源')

    clientRef.emit('connected')
    clientRef.emit('authenticated')
    await waitFor(() => logs.some(entry => entry.action === 'gateway_reported'
      && entry.observation === 'online' && entry.status === 'disabled'),
    '同一客户端重新认证后报告在线但保持停用')

    const recovered = readConnectionState()
    assert.equal(recovered.gateway_state, 'online')
    assert.equal(recovered.status, 'disabled', '重新认证不会自动恢复连接授权')
    assert.ok(recovered.version > offline.version)
    assert.equal(recovered.authorization_version, offline.authorization_version)
    const retainedDirectAccess = access.conversations.listConversations(
      owner.userId, owner.workspaceId, fixture.connection.id, {},
    ).items.find(conversation => conversation.type === 'direct')
    assert.deepEqual(
      [retainedDirectAccess.allowIntake, retainedDirectAccess.allowQuery, retainedDirectAccess.allowReply],
      [true, true, true],
      '保留的来源权限在连接停用时仍不能触发旧回复',
    )

    clientRef.emit('message.text', directFrame)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(clientRef.replyCalls.length, 2, '重新认证后停用状态仍阻止旧 req_id')
    assert.equal(storedSourceCount(), 2, '重新认证后停用状态仍阻止旧来源入箱')

    const onlineReportsBeforeEnable = logs.filter(entry => entry.action === 'gateway_reported'
      && entry.observation === 'online' && entry.status === 'enabled').length
    await fixture.enableRegisteredConnection()
    await waitFor(() => logs.filter(entry => entry.action === 'gateway_reported'
      && entry.observation === 'online' && entry.status === 'enabled').length > onlineReportsBeforeEnable,
    '管理员显式重新启用后桥接读取新授权版本')
    const enabledAfterRecovery = readConnectionState()
    assert.deepEqual([enabledAfterRecovery.gateway_state, enabledAfterRecovery.status], ['online', 'enabled'])

    clientRef.emit('message.text', directFrame)
    await waitFor(() => logs.some(entry => entry.action === 'inbound_received' && entry.duplicate === true),
      '旧消息重投被识别为重复')
    assert.equal(clientRef.replyCalls.length, 2, '重复旧来源不会复用先前 req_id 回复')
    assert.equal(storedSourceCount(), 2, '重复旧来源不会重复写入')

    const freshFrame = messageFrame({
      chatType: 'single',
      chatId: senderId,
      messageId: 'probe-recovered-message',
      requestId: 'probe-recovered-req',
      content: '重连后的全新合成原文',
    })
    clientRef.emit('message.text', freshFrame)
    await waitFor(() => clientRef.replyCalls.length === 3, '显式重新启用后新消息收到回复')
    await waitFor(() => logs.filter(entry => entry.action === 'reply_receipt' && entry.state === 'accepted').length === 3,
      '重连后的新消息取得 accepted 回执')
    assert.equal(clientRef.replyCalls[2].frame.headers.req_id, 'probe-recovered-req')
    assert.equal(storedSourceCount(), 3)

    const beforeRevoke = access.connections.list(owner.userId, owner.workspaceId, {})
      .items.find(item => item.id === fixture.connection.id)
    const revokeResponse = await fixture.adminRequest(
      'PATCH',
      `/api/v1/workspaces/${owner.workspaceId}/connections/${fixture.connection.id}`,
      { expectedVersion: beforeRevoke.version, action: 'revoke' },
    )
    assert.equal(revokeResponse.statusCode, 202, revokeResponse.body)
    assert.equal(revokeResponse.json().status, 'revoking')

    clientRef.emit('disconnected', 'synthetic revoke')
    await waitFor(() => logs.some(entry => entry.action === 'gateway_revocation_confirmed'
      && entry.httpStatus === 200), '观察到撤销中后通过签名路由确认撤销')
    assert.deepEqual(revocationCalls, [{ clearCredentials: true }],
      '撤销确认先调用提供方回调并要求清理凭据')
    assert.ok(clientRef.disconnectCalls >= 1, '提供方撤销回调已停止 fake SDK 客户端')

    const revoked = readConnectionState()
    assert.equal(revoked.status, 'revoked')
    assert.equal(revoked.gateway_state, 'revocation_confirmed')
    const signedRevocationState = await fixture.request('GET', fixture.statePath())
    assert.equal(signedRevocationState.statusCode, 200, signedRevocationState.body)
    assert.equal(signedRevocationState.json().status, 'revoked')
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

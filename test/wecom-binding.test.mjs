import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAccessServices } from '../server/access/index.mjs'
import { ApiError } from '../server/access/problem.mjs'
import { hashPassword } from '../server/access/password.mjs'
import { createLocalHttp } from '../server/local/http.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { migrateDatabase } from '../server/storage/migrate.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'

const capabilities = {
  intake: 'available', query: 'available', reply: 'available',
  group: 'unavailable', media: 'unavailable', proactive: 'unavailable',
}

function signedHeaders(secret, method, url, body, timestamp) {
  const nonce = randomUUID()
  const timestampText = String(Math.floor(timestamp / 1000))
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const canonical = [method.toUpperCase(), url, timestampText, nonce, bodyHash].join('\n')
  return {
    host: '127.0.0.1:18791',
    'x-wb-key-id': 'wecom-enrollment-test',
    'x-wb-timestamp': timestampText,
    'x-wb-nonce': nonce,
    'x-wb-signature': createHmac('sha256', secret).update(canonical, 'utf8').digest('hex'),
  }
}

function assertProblem(response, statusCode, code) {
  assert.equal(response.statusCode, statusCode, response.body)
  assert.equal(response.json().code, code, response.body)
}

test('撤回后新企微连接以签名本人挑战原子授权，挑战重放被拦截且停用后可重新启用', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-wecom-binding-'))
  const dbPath = path.join(directory, 'workbench.sqlite')
  const backupsDir = path.join(directory, 'backups')
  let db = openSQLite(dbPath)
  let app
  let clock = Date.parse('2026-12-18T01:00:00.000Z')
  const secret = randomBytes(32)
  t.after(async () => {
    await app?.close().catch(() => {})
    if (db?.isOpen) db.close()
    await rm(directory, { recursive: true, force: true })
  })
  await migrateDatabase(db, { backupsDir })
  const username = `wecom-owner-${randomUUID().slice(0, 8)}`
  const password = 'test-only-wecom-password'
  const owner = initializeInstance(db, {
    username,
    passwordHash: hashPassword(password),
    workspaceName: '企微绑定核验测试工作区',
  })
  const initialAccess = createAccessServices(db, { now: () => clock })
  const anchor = initialAccess.connections.create(owner.userId, owner.workspaceId, randomUUID(), {
    channel: 'wecom', label: '旧企微锚点',
  }).view
  const bridgeKeys = new Map([['wecom-enrollment-test', {
    keyId: 'wecom-enrollment-test', secret, connectionIds: new Set([anchor.id]),
  }]])
  let access = createAccessServices(db, { now: () => clock, bridgeKeys })
  app = createLocalHttp({
    port: 18791,
    files: [],
    databaseReady: () => db?.isOpen === true,
    getAccess: () => access,
    getBridge: () => access?.bridge,
  })
  await app.ready()

  async function bridgeRequest(method, url, body) {
    const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8')
    const headers = signedHeaders(secret, method, url, payload, clock)
    if (payload.length) headers['content-type'] = 'application/json'
    return app.inject({ method, url, headers, ...(payload.length ? { payload } : {}) })
  }

  const login = await app.inject({
    method: 'POST', url: '/api/v1/session',
    headers: { host: '127.0.0.1:18791', origin: 'http://127.0.0.1:18791', 'content-type': 'application/json' },
    payload: JSON.stringify({ username, password }),
  })
  assert.equal(login.statusCode, 200, login.body)
  const setCookie = login.headers['set-cookie']
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(';', 1)[0]
  assert.ok(cookie)
  const session = await app.inject({ method: 'GET', url: '/api/v1/session', headers: { host: '127.0.0.1:18791', cookie } })
  const csrfToken = session.json().csrfToken
  async function adminRequest(method, url, body) {
    return app.inject({
      method, url,
      headers: {
        host: '127.0.0.1:18791', origin: 'http://127.0.0.1:18791', cookie,
        'x-workbench-csrf': csrfToken,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    })
  }

  access.connections.recordVerifiedBinding(anchor.id, {
    authorizationVersion: anchor.authorizationVersion,
    providerAccountId: 'old-wecom-bot', capabilities,
    conversations: [{ providerConversationId: 'old-direct', type: 'direct', displayName: '旧本人',
      verifiedAt: new Date(clock).toISOString() }],
    senders: [{ providerSenderId: 'old-direct', displayName: '旧本人', verifiedAt: new Date(clock).toISOString() }],
  })
  const revoking = access.connections.change(owner.userId, owner.workspaceId, anchor.id, {
    expectedVersion: 2, action: 'revoke',
  }).view
  const oldRevoke = await bridgeRequest('PUT', `/bridge/v1/connections/${anchor.id}/state`, {
    authorizationVersion: revoking.authorizationVersion,
    gatewayVersion: 'gw-1', pluginVersion: 'wecom-1', providerAccountId: 'old-wecom-bot',
    observedState: 'revocation_confirmed', capabilities,
  })
  assert.equal(oldRevoke.statusCode, 200, oldRevoke.body)
  assert.equal(oldRevoke.json().status, 'revoked')

  const next = access.connections.create(owner.userId, owner.workspaceId, randomUUID(), {
    channel: 'wecom', label: '新企微连接',
  }).view
  const start = await adminRequest('POST',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${next.id}/wecom-binding`,
    { expectedVersion: next.version })
  assert.equal(start.statusCode, 200, start.body)
  assert.equal(start.json().phase, 'awaiting_bridge')
  assert.equal(start.json().connection.bindingRequired, true)
  const oldTarget = await bridgeRequest('GET', `/bridge/v1/connections/${anchor.id}/state`)
  assertProblem(oldTarget, 404, 'NOT_FOUND')
  const newState = await bridgeRequest('GET', `/bridge/v1/connections/${next.id}/state`)
  assert.equal(newState.statusCode, 200, newState.body)
  const authorizationVersion = newState.json().authorizationVersion

  const onlineBody = {
    authorizationVersion,
    state: 'online',
    providerAccountId: 'new-wecom-bot',
    gatewayVersion: 'gw-2',
    pluginVersion: 'wecom-2',
    capabilities,
  }
  const firstOnline = await bridgeRequest('PUT', `/bridge/v1/connections/${next.id}/wecom-binding`, onlineBody)
  assert.equal(firstOnline.statusCode, 200, firstOnline.body)
  assert.equal(firstOnline.json().phase, 'awaiting_challenge')
  const firstChallenge = firstOnline.json().challenge
  assert.match(firstChallenge.code, /^WB-[A-Za-z0-9_-]{12}$/u)
  assert.equal(Date.parse(firstChallenge.expiresAt), clock + 5 * 60_000)
  const webReadyToChallenge = await adminRequest('GET',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${next.id}/wecom-binding`)
  assert.equal(webReadyToChallenge.json().challenge.code, firstChallenge.code)
  assert.equal(webReadyToChallenge.json().checks.gatewayOnline, true)

  clock += 4_000
  const heartbeat = await bridgeRequest('PUT', `/bridge/v1/connections/${next.id}/wecom-binding`, onlineBody)
  assert.equal(heartbeat.json().challenge.code, firstChallenge.code)
  assert.equal(heartbeat.json().challenge.expiresAt, firstChallenge.expiresAt)
  clock = Date.parse(firstChallenge.expiresAt)
  const rotated = await bridgeRequest('PUT', `/bridge/v1/connections/${next.id}/wecom-binding`, onlineBody)
  assert.equal(rotated.statusCode, 200, rotated.body)
  assert.notEqual(rotated.json().challenge.code, firstChallenge.code)
  assert.equal(Date.parse(rotated.json().challenge.expiresAt), clock + 5 * 60_000)

  const proof = {
    authorizationVersion,
    providerAccountId: 'new-wecom-bot',
    providerSenderId: 'new-direct-person',
    providerConversationId: 'new-direct-person',
    providerMessageId: 'wecom-challenge-message-1',
    challengeCode: firstChallenge.code,
  }
  const expiredProof = await bridgeRequest('POST', `/bridge/v1/connections/${next.id}/wecom-binding/proof`, proof)
  assertProblem(expiredProof, 422, 'BINDING_PROOF_INVALID')
  proof.challengeCode = rotated.json().challenge.code
  const verifiedProof = await bridgeRequest('POST', `/bridge/v1/connections/${next.id}/wecom-binding/proof`, proof)
  assert.equal(verifiedProof.statusCode, 200, verifiedProof.body)
  assert.equal(verifiedProof.json().phase, 'ready')
  const stagedConnection = db.prepare('SELECT status, version, authorization_version FROM connections WHERE id = ?').get(next.id)
  assert.deepEqual([stagedConnection.status, stagedConnection.version, stagedConnection.authorization_version], ['disabled', start.json().connection.version + 1, authorizationVersion])
  assert.deepEqual({ ...db.prepare(`SELECT allow_intake, allow_query, allow_reply
    FROM conversation_access WHERE workspace_id = ? AND connection_id = ?`).get(owner.workspaceId, next.id) }, {
    allow_intake: 0, allow_query: 0, allow_reply: 0,
  })
  assert.equal(db.prepare('SELECT count(*) AS count FROM raw_messages').get().count, 0)

  const ready = await adminRequest('GET',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${next.id}/wecom-binding`)
  assert.equal(ready.json().phase, 'ready')
  assert.equal(ready.json().checks.directVerified, true)
  assert.equal(ready.json().connection.version, stagedConnection.version)
  const authorized = await adminRequest('POST',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${next.id}/wecom-binding/authorize`,
    { expectedVersion: ready.json().connection.version })
  assert.equal(authorized.statusCode, 200, authorized.body)
  assert.equal(authorized.json().phase, 'authorized')
  assert.equal(authorized.json().connection.status, 'enabled')
  assert.equal(authorized.json().connection.bindingRequired, false)
  const firstGrant = await bridgeRequest('GET', `/bridge/v1/connections/${next.id}/state`)
  assert.equal(firstGrant.json().intakeAuthorizedAt, new Date(clock).toISOString())
  assert.deepEqual({ ...db.prepare(`SELECT allow_intake, allow_query, allow_reply
    FROM conversation_access WHERE workspace_id = ? AND connection_id = ?`).get(owner.workspaceId, next.id) }, {
    allow_intake: 1, allow_query: 1, allow_reply: 1,
  })
  assert.equal(db.prepare(`SELECT member_user_id FROM sender_mappings
    WHERE workspace_id = ? AND connection_id = ?`).get(owner.workspaceId, next.id).member_user_id, owner.userId)

  const replayEvent = await bridgeRequest('POST', '/bridge/v1/events', {
    version: 1, connectionId: next.id, authorizationVersion: authorized.json().connection.authorizationVersion,
    providerAccountId: 'new-wecom-bot', providerConversationId: 'new-direct-person',
    providerMessageId: 'wecom-challenge-message-1', providerSenderId: 'new-direct-person',
    conversationType: 'direct', mentionsBot: false, occurredAt: new Date(clock).toISOString(),
    sourceWindowVerified: true, text: rotated.json().challenge.code, attachmentState: 'none',
  })
  assertProblem(replayEvent, 422, 'SOURCE_UNVERIFIED')
  assert.equal(db.prepare('SELECT count(*) AS count FROM raw_messages').get().count, 0)
  assert.equal(db.prepare('SELECT count(*) AS count FROM bridge_events').get().count, 0)
  assert.equal(db.prepare('SELECT count(*) AS count FROM bridge_deliveries').get().count, 0)

  const disabled = await adminRequest('PATCH', `/api/v1/workspaces/${owner.workspaceId}/connections/${next.id}`, {
    expectedVersion: authorized.json().connection.version, action: 'disable',
  })
  assert.equal(disabled.statusCode, 200, disabled.body)
  const disabledReadiness = await adminRequest('GET',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${next.id}/readiness`)
  assert.equal(disabledReadiness.json().gatewayOnline, false)
  assert.equal(disabledReadiness.json().canEnable, false)
  const prematureEnable = await adminRequest('PATCH', `/api/v1/workspaces/${owner.workspaceId}/connections/${next.id}`, {
    expectedVersion: disabled.json().version, action: 'enable',
  })
  assertProblem(prematureEnable, 409, 'CAPABILITY_UNAVAILABLE')

  const staleReport = await bridgeRequest('PUT', `/bridge/v1/connections/${next.id}/state`, {
    authorizationVersion: authorized.json().connection.authorizationVersion,
    gatewayVersion: 'gw-2', pluginVersion: 'wecom-2', providerAccountId: 'new-wecom-bot',
    observedState: 'online', capabilities,
  })
  assertProblem(staleReport, 409, 'AUTHORIZATION_CHANGED')
  const stateAfterDisable = await bridgeRequest('GET', `/bridge/v1/connections/${next.id}/state`)
  assert.equal(stateAfterDisable.json().intakeAuthorizedAt, undefined)
  const freshReport = await bridgeRequest('PUT', `/bridge/v1/connections/${next.id}/state`, {
    authorizationVersion: stateAfterDisable.json().authorizationVersion,
    gatewayVersion: 'gw-2', pluginVersion: 'wecom-2', providerAccountId: 'new-wecom-bot',
    observedState: 'online', capabilities,
  })
  assert.equal(freshReport.statusCode, 200, freshReport.body)
  const readyToEnable = await adminRequest('GET',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${next.id}/readiness`)
  assert.equal(readyToEnable.json().gatewayOnline, true)
  assert.equal(readyToEnable.json().intakeAuthorized, true)
  assert.equal(readyToEnable.json().senderMapped, true)
  assert.equal(readyToEnable.json().canEnable, true)
  clock += 1_000
  const enabled = await adminRequest('PATCH', `/api/v1/workspaces/${owner.workspaceId}/connections/${next.id}`, {
    expectedVersion: readyToEnable.json().connection.version, action: 'enable',
  })
  assert.equal(enabled.statusCode, 200, enabled.body)
  assert.equal(enabled.json().status, 'enabled')
  const nextGrant = await bridgeRequest('GET', `/bridge/v1/connections/${next.id}/state`)
  assert.equal(nextGrant.json().authorizationVersion, enabled.json().authorizationVersion)
  assert.equal(nextGrant.json().intakeAuthorizedAt, new Date(clock).toISOString())
  assert.notEqual(nextGrant.json().intakeAuthorizedAt, firstGrant.json().intakeAuthorizedAt)
  const repeatedEnable = await adminRequest('PATCH', `/api/v1/workspaces/${owner.workspaceId}/connections/${next.id}`, {
    expectedVersion: enabled.json().version, action: 'enable',
  })
  assert.equal(repeatedEnable.statusCode, 200, repeatedEnable.body)
  assert.equal(repeatedEnable.json().version, enabled.json().version)
  clock += 800
  const capabilityChange = await bridgeRequest('PUT', `/bridge/v1/connections/${next.id}/state`, {
    authorizationVersion: enabled.json().authorizationVersion,
    gatewayVersion: 'gw-2', pluginVersion: 'wecom-2', providerAccountId: 'new-wecom-bot',
    observedState: 'online', capabilities: { ...capabilities, media: 'conditional' },
  })
  assert.equal(capabilityChange.statusCode, 200, capabilityChange.body)
  assert.equal(capabilityChange.json().status, 'enabled')
  assert.equal(capabilityChange.json().authorizationVersion, enabled.json().authorizationVersion + 1)
  assert.equal(capabilityChange.json().intakeAuthorizedAt, new Date(clock).toISOString())
  assert.throws(() => access.wecomBindings.authorize(owner.userId, owner.workspaceId, next.id, {
    expectedVersion: ready.json().connection.version,
  }), error => error instanceof ApiError && error.statusCode === 409)
})

test('保留本机配置的完整撤回可为同一企微机器人自动重验，原始私聊证明可跨轮追溯且不继承权限', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-wecom-reuse-'))
  const dbPath = path.join(directory, 'workbench.sqlite')
  const backupsDir = path.join(directory, 'backups')
  const db = openSQLite(dbPath)
  let clock = Date.parse('2026-12-18T03:00:00.000Z')
  t.after(async () => {
    if (db.isOpen) db.close()
    await rm(directory, { recursive: true, force: true })
  })
  await migrateDatabase(db, { backupsDir })

  const username = `wecom-reuse-${randomUUID().slice(0, 8)}`
  const owner = initializeInstance(db, {
    username,
    passwordHash: hashPassword('test-only-wecom-password'),
    workspaceName: '企微身份复用测试工作区',
  })
  const secret = randomBytes(32)
  const anchor = createAccessServices(db, { now: () => clock }).connections.create(
    owner.userId, owner.workspaceId, randomUUID(), { channel: 'wecom', label: '企微桥接锚点' },
  ).view
  const bridgeKey = {
    keyId: 'wecom-reuse-test', secret, connectionIds: new Set([anchor.id]),
  }
  const bridgeKeys = new Map([[bridgeKey.keyId, bridgeKey]])
  const access = createAccessServices(db, { now: () => clock, bridgeKeys })
  const botId = 'approved-wecom-bot'
  const privateId = 'approved-private-person'

  function reportOnline(connectionId, gatewayVersion) {
    const state = access.bridge.getWecomBinding(bridgeKey, connectionId)
    return access.bridge.reportWecomBinding(bridgeKey, connectionId, {
      authorizationVersion: state.authorizationVersion,
      state: 'online',
      providerAccountId: botId,
      gatewayVersion,
      pluginVersion: 'wecom-test-plugin',
      capabilities,
    })
  }

  function authorize(connectionId) {
    const view = access.wecomBindings.get(owner.userId, owner.workspaceId, connectionId)
    return access.wecomBindings.authorize(owner.userId, owner.workspaceId, connectionId, {
      expectedVersion: view.connection.version,
    })
  }

  function completeRevoke(connectionId, retainLocalConfiguration, gatewayVersion) {
    const view = access.wecomBindings.get(owner.userId, owner.workspaceId, connectionId)
    const revoking = access.connections.change(owner.userId, owner.workspaceId, connectionId, {
      expectedVersion: view.connection.version,
      action: 'revoke',
      retainLocalConfiguration,
    }).view
    access.connections.reportGatewayState(connectionId, {
      authorizationVersion: revoking.authorizationVersion,
      providerAccountId: botId,
      capabilities,
      observedState: 'revocation_confirmed',
      gatewayVersion,
      pluginVersion: 'wecom-test-plugin',
    })
  }

  function enrollFresh(connectionId, expectedVersion, gatewayVersion, messageId) {
    const started = access.wecomBindings.start(owner.userId, owner.workspaceId, connectionId, { expectedVersion })
    const online = reportOnline(connectionId, gatewayVersion)
    assert.equal(online.phase, 'awaiting_challenge')
    assert.ok(online.challenge?.code)
    const state = access.bridge.getWecomBinding(bridgeKey, connectionId)
    const proof = access.bridge.verifyWecomBindingProof(bridgeKey, connectionId, {
      authorizationVersion: state.authorizationVersion,
      providerAccountId: botId,
      providerSenderId: privateId,
      providerConversationId: privateId,
      providerMessageId: messageId,
      challengeCode: online.challenge.code,
    })
    assert.equal(proof.phase, 'ready')
    return authorize(connectionId)
  }

  const firstStart = access.wecomBindings.start(owner.userId, owner.workspaceId, anchor.id, {
    expectedVersion: anchor.version,
  })
  assert.equal(firstStart.phase, 'awaiting_bridge')
  const firstOnline = reportOnline(anchor.id, 'gw-first')
  assert.equal(firstOnline.phase, 'awaiting_challenge')
  const firstState = access.bridge.getWecomBinding(bridgeKey, anchor.id)
  const firstProof = access.bridge.verifyWecomBindingProof(bridgeKey, anchor.id, {
    authorizationVersion: firstState.authorizationVersion,
    providerAccountId: botId,
    providerSenderId: privateId,
    providerConversationId: privateId,
    providerMessageId: 'approved-private-proof-1',
    challengeCode: firstOnline.challenge.code,
  })
  assert.equal(firstProof.phase, 'ready')
  assert.equal(authorize(anchor.id).phase, 'authorized')
  const root = db.prepare(`SELECT proof_message_digest, proof_verified_at FROM wecom_bindings
    WHERE connection_id = ?`).get(anchor.id)
  assert.equal(root.proof_message_digest.length, 43)
  assert.ok(root.proof_verified_at)

  completeRevoke(anchor.id, true, 'gw-first')
  const second = access.connections.create(owner.userId, owner.workspaceId, randomUUID(), {
    channel: 'wecom', label: '企微重新登记一',
  }).view
  const secondStart = access.wecomBindings.start(owner.userId, owner.workspaceId, second.id, {
    expectedVersion: second.version,
  })
  const secondOnline = reportOnline(second.id, 'gw-second')
  assert.equal(secondOnline.phase, 'ready')
  assert.equal(secondOnline.challenge, null)
  const secondReady = access.wecomBindings.get(owner.userId, owner.workspaceId, second.id)
  assert.equal(secondReady.privateIdentityReused, true)
  assert.equal(secondReady.checks.directVerified, true)
  assert.equal(secondReady.verifiedSender, privateId)
  assert.equal(secondReady.challenge, null)
  const stagedIdentity = db.prepare(`SELECT identity_source_connection_id, proof_message_digest,
    verified_sender_id, verified_conversation_id FROM wecom_bindings WHERE connection_id = ?`).get(second.id)
  assert.deepEqual({ ...stagedIdentity }, {
    identity_source_connection_id: anchor.id,
    proof_message_digest: null,
    verified_sender_id: null,
    verified_conversation_id: null,
  })
  assert.deepEqual({ ...db.prepare(`SELECT allow_intake, allow_query, allow_reply
    FROM conversation_access WHERE workspace_id = ? AND connection_id = ?`).get(owner.workspaceId, second.id) }, {
    allow_intake: 0, allow_query: 0, allow_reply: 0,
  })
  assert.equal(db.prepare(`SELECT member_user_id FROM sender_mappings
    WHERE workspace_id = ? AND connection_id = ?`).get(owner.workspaceId, second.id).member_user_id, null)
  const secondVersion = secondReady.connection.version
  clock += 1_000
  assert.equal(reportOnline(second.id, 'gw-second').phase, 'ready')
  assert.equal(access.wecomBindings.get(owner.userId, owner.workspaceId, second.id).connection.version, secondVersion)

  const secondAuthorized = access.wecomBindings.authorize(owner.userId, owner.workspaceId, second.id, {
    expectedVersion: secondVersion,
  })
  assert.equal(secondAuthorized.phase, 'authorized')
  assert.equal(secondAuthorized.privateIdentityReused, true)
  assert.deepEqual({ ...db.prepare(`SELECT allow_intake, allow_query, allow_reply
    FROM conversation_access WHERE workspace_id = ? AND connection_id = ?`).get(owner.workspaceId, second.id) }, {
    allow_intake: 1, allow_query: 1, allow_reply: 1,
  })
  assert.equal(db.prepare(`SELECT member_user_id FROM sender_mappings
    WHERE workspace_id = ? AND connection_id = ?`).get(owner.workspaceId, second.id).member_user_id, owner.userId)

  completeRevoke(second.id, true, 'gw-second')
  const third = access.connections.create(owner.userId, owner.workspaceId, randomUUID(), {
    channel: 'wecom', label: '企微重新登记二',
  }).view
  const thirdStart = access.wecomBindings.start(owner.userId, owner.workspaceId, third.id, {
    expectedVersion: third.version,
  })
  assert.equal(reportOnline(third.id, 'gw-third').phase, 'ready')
  assert.equal(access.wecomBindings.get(owner.userId, owner.workspaceId, third.id).privateIdentityReused, true)
  assert.equal(db.prepare('SELECT identity_source_connection_id FROM wecom_bindings WHERE connection_id = ?')
    .get(third.id).identity_source_connection_id, anchor.id)
  assert.equal(authorize(third.id).phase, 'authorized')

  completeRevoke(third.id, false, 'gw-third')
  const fourth = access.connections.create(owner.userId, owner.workspaceId, randomUUID(), {
    channel: 'wecom', label: '企微完整撤回后重新登记',
  }).view
  const fourthStart = enrollFresh(fourth.id, fourth.version, 'gw-fourth', 'approved-private-proof-4')
  assert.equal(fourthStart.phase, 'authorized')
  assert.equal(db.prepare('SELECT identity_source_connection_id FROM wecom_bindings WHERE connection_id = ?')
    .get(fourth.id).identity_source_connection_id, null)
})

test('个人微信停用后 readiness 使用通用连接规则，并保留收件授权和成员映射以便显式重启用', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-wechat-readiness-'))
  const dbPath = path.join(directory, 'workbench.sqlite')
  const db = openSQLite(dbPath)
  let app
  let clock = Date.parse('2026-12-18T05:00:00.000Z')
  const secret = randomBytes(32)
  t.after(async () => {
    await app?.close().catch(() => {})
    if (db?.isOpen) db.close()
    await rm(directory, { recursive: true, force: true })
  })
  await migrateDatabase(db, { backupsDir: path.join(directory, 'backups') })

  const username = `wechat-readiness-${randomUUID().slice(0, 8)}`
  const password = 'test-only-wechat-password'
  const owner = initializeInstance(db, {
    username,
    passwordHash: hashPassword(password),
    workspaceName: '个人微信重新启用测试工作区',
  })
  const bridgeKey = {
    keyId: 'wecom-enrollment-test', secret, connectionIds: new Set(),
  }
  const bridgeKeys = new Map([[bridgeKey.keyId, bridgeKey]])
  const access = createAccessServices(db, { now: () => clock, bridgeKeys })
  app = createLocalHttp({
    port: 18791,
    files: [],
    databaseReady: () => db?.isOpen === true,
    getAccess: () => access,
    getBridge: () => access?.bridge,
  })
  await app.ready()

  async function bridgeRequest(method, url, body) {
    const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8')
    const headers = signedHeaders(secret, method, url, payload, clock)
    if (payload.length) headers['content-type'] = 'application/json'
    return app.inject({ method, url, headers, ...(payload.length ? { payload } : {}) })
  }

  const login = await app.inject({
    method: 'POST', url: '/api/v1/session',
    headers: { host: '127.0.0.1:18791', origin: 'http://127.0.0.1:18791', 'content-type': 'application/json' },
    payload: JSON.stringify({ username, password }),
  })
  assert.equal(login.statusCode, 200, login.body)
  const setCookie = login.headers['set-cookie']
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(';', 1)[0]
  assert.ok(cookie)
  const session = await app.inject({
    method: 'GET', url: '/api/v1/session', headers: { host: '127.0.0.1:18791', cookie },
  })
  const csrfToken = session.json().csrfToken
  async function adminRequest(method, url, body) {
    return app.inject({
      method, url,
      headers: {
        host: '127.0.0.1:18791', origin: 'http://127.0.0.1:18791', cookie,
        'x-workbench-csrf': csrfToken,
        ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    })
  }

  const created = await adminRequest('POST', `/api/v1/workspaces/${owner.workspaceId}/connections`, {
    channel: 'wechat', label: '个人微信 ClawBot 测试连接',
  })
  assert.equal(created.statusCode, 201, created.body)
  const connection = created.json()
  bridgeKey.connectionIds.add(connection.id)

  const onlineReport = {
    authorizationVersion: connection.authorizationVersion,
    gatewayVersion: 'wechat-gateway-test-1',
    pluginVersion: 'wechat-plugin-test-1',
    providerAccountId: 'wechat-test-account',
    observedState: 'online',
    capabilities,
    conversations: [{
      providerConversationId: 'wechat-direct-room', type: 'direct', displayName: '个人微信本人私聊',
      verifiedAt: new Date(clock).toISOString(),
    }],
    senders: [{
      providerSenderId: 'wechat-owner-sender', displayName: '个人微信本人',
      verifiedAt: new Date(clock).toISOString(),
    }],
  }
  const firstOnline = await bridgeRequest('PUT', `/bridge/v1/connections/${connection.id}/state`, onlineReport)
  assert.equal(firstOnline.statusCode, 200, firstOnline.body)
  assert.equal(firstOnline.json().status, 'disabled')

  const conversation = access.conversations.listConversations(
    owner.userId, owner.workspaceId, connection.id, {},
  ).items[0]
  access.conversations.putConversation(
    owner.userId, owner.workspaceId, connection.id, conversation.id, {
      expectedVersion: conversation.version, allowIntake: true, allowQuery: false, allowReply: false,
    },
  )
  const sender = access.conversations.listSenders(owner.userId, owner.workspaceId, connection.id, {}).items[0]
  access.conversations.putSender(owner.userId, owner.workspaceId, connection.id, sender.senderRef, {
    expectedVersion: sender.version, memberUserId: owner.userId,
  })
  const connectionAfterSetup = access.connections.list(owner.userId, owner.workspaceId, {}).items[0]
  const freshInitialReport = await bridgeRequest('PUT', `/bridge/v1/connections/${connection.id}/state`, {
    ...onlineReport,
    authorizationVersion: connectionAfterSetup.authorizationVersion,
  })
  assert.equal(freshInitialReport.statusCode, 200, freshInitialReport.body)
  const readyInitially = await adminRequest('GET',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/readiness`)
  assert.equal(readyInitially.statusCode, 200, readyInitially.body)
  assert.equal(readyInitially.json().canEnable, true)
  const initiallyEnabled = await adminRequest('PATCH', `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}`, {
    expectedVersion: readyInitially.json().connection.version,
    action: 'enable',
  })
  assert.equal(initiallyEnabled.statusCode, 200, initiallyEnabled.body)
  assert.equal(initiallyEnabled.json().status, 'enabled')

  const disabled = await adminRequest('PATCH', `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}`, {
    expectedVersion: initiallyEnabled.json().version,
    action: 'disable',
  })
  assert.equal(disabled.statusCode, 200, disabled.body)
  const readinessAfterDisable = await adminRequest('GET',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/readiness`)
  assert.equal(readinessAfterDisable.statusCode, 200, readinessAfterDisable.body)
  assert.equal(readinessAfterDisable.json().gatewayOnline, false)
  assert.equal(readinessAfterDisable.json().intakeAuthorized, true)
  assert.equal(readinessAfterDisable.json().senderMapped, true)
  assert.equal(readinessAfterDisable.json().canEnable, false)

  const stateAfterDisable = await bridgeRequest('GET', `/bridge/v1/connections/${connection.id}/state`)
  assert.equal(stateAfterDisable.statusCode, 200, stateAfterDisable.body)
  const staleReport = await bridgeRequest('PUT', `/bridge/v1/connections/${connection.id}/state`, {
    ...onlineReport,
    authorizationVersion: initiallyEnabled.json().authorizationVersion,
  })
  assertProblem(staleReport, 409, 'AUTHORIZATION_CHANGED')
  const freshReport = await bridgeRequest('PUT', `/bridge/v1/connections/${connection.id}/state`, {
    ...onlineReport,
    authorizationVersion: stateAfterDisable.json().authorizationVersion,
  })
  assert.equal(freshReport.statusCode, 200, freshReport.body)
  const readyToEnable = await adminRequest('GET',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/readiness`)
  assert.equal(readyToEnable.statusCode, 200, readyToEnable.body)
  assert.equal(readyToEnable.json().connection.channel, 'wechat')
  assert.equal(readyToEnable.json().gatewayOnline, true)
  assert.equal(readyToEnable.json().intakeAuthorized, true)
  assert.equal(readyToEnable.json().senderMapped, true)
  assert.equal(readyToEnable.json().canEnable, true)
  const wecomEnrollment = await adminRequest('GET',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/wecom-binding`)
  assertProblem(wecomEnrollment, 409, 'BINDING_CONFLICT')

  const enabled = await adminRequest('PATCH', `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}`, {
    expectedVersion: readyToEnable.json().connection.version,
    action: 'enable',
  })
  assert.equal(enabled.statusCode, 200, enabled.body)
  assert.equal(enabled.json().status, 'enabled')
  assert.equal(enabled.json().authorizationVersion, stateAfterDisable.json().authorizationVersion + 1)

  const retainedConversation = access.conversations.listConversations(
    owner.userId, owner.workspaceId, connection.id, {},
  ).items[0]
  assert.equal(retainedConversation.allowIntake, true)
  assert.equal(access.conversations.listSenders(owner.userId, owner.workspaceId, connection.id, {}).items[0].memberUserId,
    owner.userId)

  const otherWorkspace = access.workspaces.create(owner.userId, randomUUID(), {
    name: '其他工作区',
  }).view
  assert.throws(() => access.connections.readiness(
    owner.userId, otherWorkspace.id, connection.id,
  ), error => error.statusCode === 404)

  const memberUserId = randomUUID()
  db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(memberUserId, `wechat-reader-${memberUserId.slice(0, 8)}`, 'test-only-placeholder', clock)
  access.workspaces.putMember(owner.userId, owner.workspaceId, memberUserId, {
    expectedVersion: null,
    role: 'member',
    status: 'active',
    permissions: [],
  })
  assert.throws(() => access.connections.readiness(
    memberUserId, owner.workspaceId, connection.id,
  ), error => error.statusCode === 403)
})

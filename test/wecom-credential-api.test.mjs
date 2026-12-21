import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAccessServices } from '../server/access/index.mjs'
import { workspacePermissions } from '../server/access/permissions.mjs'
import { hashPassword } from '../server/access/password.mjs'
import { createLocalHttp } from '../server/local/http.mjs'
import { createLocalAccount } from '../server/local/accounts.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { migrateDatabase, schemaMigrations } from '../server/storage/migrate.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'

const approvedBotId = 'approved-test-wecom-bot'
const testSecret = 'fake-wecom-secret-for-api-tests-only'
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
    host: '127.0.0.1:18793',
    'x-wb-key-id': 'wecom-credential-test',
    'x-wb-timestamp': timestampText,
    'x-wb-nonce': nonce,
    'x-wb-signature': createHmac('sha256', secret).update(canonical, 'utf8').digest('hex'),
  }
}

function assertProblem(response, statusCode, code) {
  assert.equal(response.statusCode, statusCode, response.body)
  assert.equal(response.json().code, code, response.body)
}

async function createFixture(t, { writeWeComCredentials = async () => {} } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-wecom-credentials-'))
  const db = openSQLite(path.join(directory, 'workbench.sqlite'))
  const secret = randomBytes(32)
  const clock = Date.parse('2026-12-18T05:00:00.000Z')
  let app
  t.after(async () => {
    await app?.close().catch(() => {})
    if (db.isOpen) db.close()
    await rm(directory, { recursive: true, force: true })
  })
  await migrateDatabase(db, { backupsDir: path.join(directory, 'backups') })
  const username = `wecom-credential-${randomUUID().slice(0, 8)}`
  const password = 'test-only-workbench-password'
  const owner = initializeInstance(db, {
    username,
    passwordHash: hashPassword(password),
    workspaceName: '企微凭据 API 测试工作区',
  })
  const initialAccess = createAccessServices(db, { now: () => clock })
  const anchor = initialAccess.connections.create(owner.userId, owner.workspaceId, randomUUID(), {
    channel: 'wecom', label: '获准测试机器人锚点',
  }).view
  const bridgeKey = {
    keyId: 'wecom-credential-test',
    secret,
    connectionIds: new Set([anchor.id]),
  }
  const bridgeKeys = new Map([[bridgeKey.keyId, bridgeKey]])
  const access = createAccessServices(db, { now: () => clock, bridgeKeys, writeWeComCredentials })
  app = createLocalHttp({
    port: 18793,
    files: [],
    databaseReady: () => db.isOpen,
    getAccess: () => access,
    getBridge: () => access.bridge,
  })
  await app.ready()

  async function login(user) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/session',
      headers: { host: '127.0.0.1:18793', origin: 'http://127.0.0.1:18793', 'content-type': 'application/json' },
      payload: JSON.stringify({ username: user.username, password: user.password }),
    })
    assert.equal(response.statusCode, 200, response.body)
    const setCookie = response.headers['set-cookie']
    const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(';', 1)[0]
    assert.ok(cookie)
    const session = await app.inject({ method: 'GET', url: '/api/v1/session', headers: { host: '127.0.0.1:18793', cookie } })
    assert.equal(session.statusCode, 200, session.body)
    return { cookie, csrfToken: session.json().csrfToken }
  }

  const ownerCredentials = await login({ username, password })
  async function adminRequest(credentials, method, url, body) {
    return app.inject({
      method,
      url,
      headers: {
        host: '127.0.0.1:18793',
        origin: 'http://127.0.0.1:18793',
        cookie: credentials.cookie,
        'x-workbench-csrf': credentials.csrfToken,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    })
  }
  async function bridgeRequest(method, url, body) {
    const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8')
    const headers = signedHeaders(secret, method, url, payload, clock)
    if (payload.length) headers['content-type'] = 'application/json'
    return app.inject({ method, url, headers, ...(payload.length ? { payload } : {}) })
  }
  async function addOrdinaryAdmin() {
    const user = createLocalAccount(db, {
      username: `wecom-ordinary-${randomUUID().slice(0, 8)}`,
      passwordHash: hashPassword(password),
      now: () => clock,
    })
    const account = db.prepare('SELECT username FROM users WHERE id = ?').get(user.userId)
    access.workspaces.putMember(owner.userId, owner.workspaceId, user.userId, {
      expectedVersion: null,
      role: 'admin',
      status: 'active',
      permissions: [...workspacePermissions],
    })
    return { ...user, username: account.username, password }
  }

  return {
    access, adminRequest, anchor, bridgeKey, bridgeRequest, clock, db,
    login, owner, ownerCredentials, secret, username, password,
    addOrdinaryAdmin,
  }
}

async function createAwaitingCredentialsBinding(fixture, { retainLocalConfiguration = false } = {}) {
  const { access, adminRequest, anchor, bridgeRequest, owner, ownerCredentials } = fixture
  const bound = access.connections.recordVerifiedBinding(anchor.id, {
    authorizationVersion: anchor.authorizationVersion,
    providerAccountId: approvedBotId,
    capabilities,
    conversations: [{ providerConversationId: 'legacy-approved-private', type: 'direct', displayName: '测试本人私聊',
      verifiedAt: new Date(fixture.clock).toISOString() }],
    senders: [{ providerSenderId: 'legacy-approved-private', displayName: '测试发送者',
      verifiedAt: new Date(fixture.clock).toISOString() }],
  })
  const revoking = access.connections.change(owner.userId, owner.workspaceId, anchor.id, {
    expectedVersion: bound.version,
    action: 'revoke',
    retainLocalConfiguration,
  }).view
  const revokeConfirmation = await bridgeRequest('PUT', `/bridge/v1/connections/${anchor.id}/state`, {
    authorizationVersion: revoking.authorizationVersion,
    gatewayVersion: 'gw-old',
    pluginVersion: 'wecom-old',
    providerAccountId: approvedBotId,
    observedState: 'revocation_confirmed',
    capabilities,
  })
  assert.equal(revokeConfirmation.statusCode, 200, revokeConfirmation.body)
  assert.equal(revokeConfirmation.json().status, 'revoked')

  const connection = access.connections.create(owner.userId, owner.workspaceId, randomUUID(), {
    channel: 'wecom', label: '新企微凭据登记',
  }).view
  const started = await adminRequest(ownerCredentials, 'POST',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/wecom-binding`,
    { expectedVersion: connection.version })
  assert.equal(started.statusCode, 200, started.body)
  const signedState = await bridgeRequest('GET', `/bridge/v1/connections/${connection.id}/state`)
  assert.equal(signedState.statusCode, 200, signedState.body)
  const credentialState = await bridgeRequest('PUT', `/bridge/v1/connections/${connection.id}/wecom-binding`, {
    authorizationVersion: signedState.json().authorizationVersion,
    state: 'awaiting_credentials',
  })
  assert.equal(credentialState.statusCode, 200, credentialState.body)
  assert.equal(credentialState.json().phase, 'awaiting_credentials')
  return { connection, started, credentialState }
}

test('获准初始化用户登记凭据后仍须完成签名核验和最终授权，响应与审计不暴露 secret', async t => {
  const writerCalls = []
  const fixture = await createFixture(t, {
    writeWeComCredentials: async input => { writerCalls.push({ ...input }) },
  })
  const { access, adminRequest, db, owner, ownerCredentials } = fixture
  const { connection } = await createAwaitingCredentialsBinding(fixture)
  const path = `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/wecom-binding`
  const before = await adminRequest(ownerCredentials, 'GET', path)
  assert.equal(before.statusCode, 200, before.body)
  assert.equal(before.json().phase, 'awaiting_credentials')
  assert.equal(before.json().canConfigureCredentials, true)

  const stale = await adminRequest(ownerCredentials, 'POST', `${path}/credentials`, {
    expectedVersion: before.json().connection.version - 1,
    botId: approvedBotId,
    secret: testSecret,
  })
  assertProblem(stale, 409, 'VERSION_CONFLICT')
  assert.equal(writerCalls.length, 0)

  const wrongBot = await adminRequest(ownerCredentials, 'POST', `${path}/credentials`, {
    expectedVersion: before.json().connection.version,
    botId: 'unapproved-wecom-bot',
    secret: testSecret,
  })
  assertProblem(wrongBot, 409, 'BINDING_CONFLICT')
  assert.equal(writerCalls.length, 0)
  assert.equal(db.prepare('SELECT version FROM connections WHERE id = ?').get(connection.id).version,
    before.json().connection.version)

  const ordinary = await fixture.addOrdinaryAdmin()
  const ordinaryCredentials = await fixture.login(ordinary)
  const ordinaryView = await adminRequest(ordinaryCredentials, 'GET', path)
  assert.equal(ordinaryView.statusCode, 200, ordinaryView.body)
  assert.notEqual(ordinaryView.json().canConfigureCredentials, true)
  const ordinarySave = await adminRequest(ordinaryCredentials, 'POST', `${path}/credentials`, {
    expectedVersion: before.json().connection.version,
    botId: approvedBotId,
    secret: testSecret,
  })
  assertProblem(ordinarySave, 403, 'FORBIDDEN')
  assert.equal(writerCalls.length, 0)

  const save = await adminRequest(ownerCredentials, 'POST', `${path}/credentials`, {
    expectedVersion: before.json().connection.version,
    botId: approvedBotId,
    secret: testSecret,
  })
  assert.equal(save.statusCode, 200, save.body)
  assert.deepEqual(save.json(), { saved: true })
  assert.equal(JSON.stringify(save.json()).includes(testSecret), false)
  assert.deepEqual(writerCalls, [{ botId: approvedBotId, secret: testSecret }])

  const connectionRow = db.prepare(`SELECT status, provider_account_id,
    intake_authorized_at FROM connections WHERE id = ?`).get(connection.id)
  assert.notEqual(connectionRow.status, 'enabled')
  assert.equal(connectionRow.provider_account_id, approvedBotId)
  assert.equal(connectionRow.intake_authorized_at, null)
  assert.equal(db.prepare('SELECT count(*) AS count FROM conversation_access WHERE connection_id = ?')
    .get(connection.id).count, 0)
  assert.equal(db.prepare('SELECT count(*) AS count FROM sender_mappings WHERE connection_id = ?')
    .get(connection.id).count, 0)
  assert.equal(db.prepare('SELECT phase FROM wecom_bindings WHERE connection_id = ?').get(connection.id).phase,
    'connecting')
  const afterSave = await adminRequest(ownerCredentials, 'GET', path)
  assert.equal(afterSave.json().phase, 'connecting')
  assert.notEqual(afterSave.json().canConfigureCredentials, true)
  const audits = db.prepare('SELECT details_json FROM audit_events').all()
  assert.equal(JSON.stringify(audits).includes(testSecret), false)

  const gatewayState = await fixture.bridgeRequest('GET', `/bridge/v1/connections/${connection.id}/state`)
  const online = await fixture.bridgeRequest('PUT', `/bridge/v1/connections/${connection.id}/wecom-binding`, {
    authorizationVersion: gatewayState.json().authorizationVersion,
    state: 'online',
    providerAccountId: approvedBotId,
    gatewayVersion: 'gw-after-credential-save',
    pluginVersion: 'wecom-after-credential-save',
    capabilities,
  })
  assert.equal(online.statusCode, 200, online.body)
  assert.equal(online.json().phase, 'awaiting_challenge')
  const proofState = await fixture.bridgeRequest('GET', `/bridge/v1/connections/${connection.id}/wecom-binding`)
  const proof = await fixture.bridgeRequest('POST', `/bridge/v1/connections/${connection.id}/wecom-binding/proof`, {
    authorizationVersion: proofState.json().authorizationVersion,
    providerAccountId: approvedBotId,
    providerSenderId: 'credential-flow-private-person',
    providerConversationId: 'credential-flow-private-person',
    providerMessageId: 'credential-flow-proof-message',
    challengeCode: online.json().challenge.code,
  })
  assert.equal(proof.statusCode, 200, proof.body)
  assert.equal(proof.json().phase, 'ready')
  const ready = await adminRequest(ownerCredentials, 'GET', path)
  assert.equal(ready.json().phase, 'ready')
  assert.equal(ready.json().checks.directVerified, true)
  assert.equal(ready.json().connection.status, 'disabled')
  assert.equal(ready.json().connection.bindingRequired, true)
  assert.deepEqual({ ...db.prepare(`SELECT allow_intake, allow_query, allow_reply FROM conversation_access
    WHERE workspace_id = ? AND connection_id = ?`).get(owner.workspaceId, connection.id) }, {
    allow_intake: 0, allow_query: 0, allow_reply: 0,
  })
  assert.equal(db.prepare('SELECT member_user_id FROM sender_mappings WHERE connection_id = ?')
    .get(connection.id).member_user_id, null)
  const readiness = await adminRequest(ownerCredentials, 'GET',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/readiness`)
  assert.equal(readiness.json().canEnable, false)

  const authorized = await adminRequest(ownerCredentials, 'POST', `${path}/authorize`, {
    expectedVersion: ready.json().connection.version,
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  assert.equal(authorized.json().phase, 'authorized')
  assert.equal(authorized.json().connection.status, 'enabled')
  assert.deepEqual({ ...db.prepare(`SELECT allow_intake, allow_query, allow_reply FROM conversation_access
    WHERE workspace_id = ? AND connection_id = ?`).get(owner.workspaceId, connection.id) }, {
    allow_intake: 1, allow_query: 1, allow_reply: 1,
  })
  assert.equal(db.prepare('SELECT member_user_id FROM sender_mappings WHERE connection_id = ?')
    .get(connection.id).member_user_id, owner.userId)
})

test('只允许完整撤回的 Bot，保留本机配置后不开放凭据写入', async t => {
  let writes = 0
  const fixture = await createFixture(t, { writeWeComCredentials: async () => { writes += 1 } })
  const { adminRequest, db, owner, ownerCredentials } = fixture
  const { connection } = await createAwaitingCredentialsBinding(fixture, { retainLocalConfiguration: true })
  const path = `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/wecom-binding`
  const view = await adminRequest(ownerCredentials, 'GET', path)
  assert.equal(view.statusCode, 200, view.body)
  assert.equal(view.json().phase, 'awaiting_credentials')
  assert.notEqual(view.json().canConfigureCredentials, true)
  const save = await adminRequest(ownerCredentials, 'POST', `${path}/credentials`, {
    expectedVersion: view.json().connection.version,
    botId: approvedBotId,
    secret: testSecret,
  })
  assertProblem(save, 409, 'BINDING_CONFLICT')
  assert.equal(writes, 0)
  assert.equal(db.prepare('SELECT retain_local_configuration FROM connections WHERE id = ?')
    .get(fixture.anchor.id).retain_local_configuration, 1)
})

test('本机凭据写入进行中会锁住连接状态变更，完成后仍不授予消息权限', async t => {
  let markWriterStarted
  let releaseWriter
  const writerStarted = new Promise(resolve => { markWriterStarted = resolve })
  const writerRelease = new Promise(resolve => { releaseWriter = resolve })
  t.after(() => releaseWriter())
  const fixture = await createFixture(t, {
    writeWeComCredentials: async ({ botId, secret }) => {
      assert.equal(botId, approvedBotId)
      assert.equal(secret, testSecret)
      markWriterStarted()
      await writerRelease
    },
  })
  const { adminRequest, db, owner, ownerCredentials } = fixture
  const { connection } = await createAwaitingCredentialsBinding(fixture)
  const path = `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/wecom-binding`
  const view = await adminRequest(ownerCredentials, 'GET', path)
  const request = adminRequest(ownerCredentials, 'POST', `${path}/credentials`, {
    expectedVersion: view.json().connection.version,
    botId: approvedBotId,
    secret: testSecret,
  })
  const writerStartedResult = await Promise.race([
    writerStarted.then(() => ({ started: true })),
    request.then(response => ({ started: false, response })),
  ])
  assert.equal(writerStartedResult.started, true,
    writerStartedResult.response?.body ?? 'credential writer was not invoked')

  const gatewayState = await fixture.bridgeRequest('GET', `/bridge/v1/connections/${connection.id}/state`)
  const online = await fixture.bridgeRequest('PUT', `/bridge/v1/connections/${connection.id}/wecom-binding`, {
    authorizationVersion: gatewayState.json().authorizationVersion,
    state: 'online',
    providerAccountId: approvedBotId,
    gatewayVersion: 'gw-during-credential-save',
    pluginVersion: 'wecom-during-credential-save',
    capabilities,
  })
  assert.equal(online.statusCode, 200, online.body)
  assert.equal(online.json().phase, 'awaiting_challenge')

  const pinnedVersion = db.prepare('SELECT version FROM connections WHERE id = ?').get(connection.id).version
  const revoke = await adminRequest(ownerCredentials, 'PATCH',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}`, {
      expectedVersion: pinnedVersion,
      action: 'revoke',
      retainLocalConfiguration: false,
    })
  assertProblem(revoke, 409, 'WECOM_CREDENTIAL_SAVE_PENDING')

  releaseWriter()
  const saved = await request
  assert.equal(saved.statusCode, 200, saved.body)
  assert.deepEqual(saved.json(), { saved: true })
  const progress = await adminRequest(ownerCredentials, 'GET',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/wecom-binding`)
  assert.equal(progress.json().phase, 'awaiting_challenge')
  assert.equal(progress.json().challenge.code, online.json().challenge.code)
  const row = db.prepare(`SELECT status, intake_authorized_at, authorization_version
    FROM connections WHERE id = ?`).get(connection.id)
  assert.notEqual(row.status, 'enabled')
  assert.equal(row.intake_authorized_at, null)
  assert.equal(db.prepare('SELECT count(*) AS count FROM conversation_access WHERE connection_id = ?')
    .get(connection.id).count, 0)
  assert.equal(db.prepare('SELECT count(*) AS count FROM sender_mappings WHERE connection_id = ?')
    .get(connection.id).count, 0)
})

test('本机写入失败返回通用错误，不把异常中的 secret 放入响应或审计', async t => {
  const fixture = await createFixture(t, {
    writeWeComCredentials: async () => { throw new Error(`local writer rejected ${testSecret}`) },
  })
  const { adminRequest, db, owner, ownerCredentials } = fixture
  const { connection } = await createAwaitingCredentialsBinding(fixture)
  const path = `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/wecom-binding`
  const view = await adminRequest(ownerCredentials, 'GET', path)
  const response = await adminRequest(ownerCredentials, 'POST', `${path}/credentials`, {
    expectedVersion: view.json().connection.version,
    botId: approvedBotId,
    secret: testSecret,
  })
  assertProblem(response, 503, 'WECOM_LOCAL_CONFIG_UNAVAILABLE')
  assert.equal(JSON.stringify(response.json()).includes(testSecret), false)
  const audits = db.prepare('SELECT details_json FROM audit_events').all()
  assert.equal(JSON.stringify(audits).includes(testSecret), false)
})

test('本机配置发现并发冲突时返回安全冲突码，不回传底层错误', async t => {
  const fixture = await createFixture(t, {
    writeWeComCredentials: async () => {
      throw Object.assign(new Error(`config differs ${testSecret}`), { code: 'WECOM_LOCAL_CONFIG_CONFLICT' })
    },
  })
  const { adminRequest, owner, ownerCredentials } = fixture
  const { connection } = await createAwaitingCredentialsBinding(fixture)
  const path = `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/wecom-binding`
  const view = await adminRequest(ownerCredentials, 'GET', path)
  const response = await adminRequest(ownerCredentials, 'POST', `${path}/credentials`, {
    expectedVersion: view.json().connection.version,
    botId: approvedBotId,
    secret: testSecret,
  })
  assertProblem(response, 409, 'WECOM_LOCAL_CONFIG_CONFLICT')
  assert.equal(JSON.stringify(response.json()).includes(testSecret), false)
})

test('已有授权的企微连接不能再调用本机凭据登记接口', async t => {
  let writerCalls = 0
  const fixture = await createFixture(t, { writeWeComCredentials: async () => { writerCalls += 1 } })
  const { access, adminRequest, bridgeRequest, owner, ownerCredentials } = fixture
  const connection = fixture.anchor
  const started = await adminRequest(ownerCredentials, 'POST',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/wecom-binding`,
    { expectedVersion: connection.version })
  assert.equal(started.statusCode, 200, started.body)

  const bridgeState = await bridgeRequest('GET', `/bridge/v1/connections/${connection.id}/wecom-binding`)
  const online = await bridgeRequest('PUT', `/bridge/v1/connections/${connection.id}/wecom-binding`, {
    authorizationVersion: bridgeState.json().authorizationVersion,
    state: 'online',
    providerAccountId: approvedBotId,
    gatewayVersion: 'gw-authorized',
    pluginVersion: 'wecom-authorized',
    capabilities,
  })
  assert.equal(online.statusCode, 200, online.body)
  assert.equal(online.json().phase, 'awaiting_challenge')
  const proofState = await bridgeRequest('GET', `/bridge/v1/connections/${connection.id}/wecom-binding`)
  const proof = await bridgeRequest('POST', `/bridge/v1/connections/${connection.id}/wecom-binding/proof`, {
    authorizationVersion: proofState.json().authorizationVersion,
    providerAccountId: approvedBotId,
    providerSenderId: 'authorized-private-person',
    providerConversationId: 'authorized-private-person',
    providerMessageId: 'authorized-binding-proof',
    challengeCode: online.json().challenge.code,
  })
  assert.equal(proof.statusCode, 200, proof.body)
  const ready = await adminRequest(ownerCredentials, 'GET',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/wecom-binding`)
  const authorized = await adminRequest(ownerCredentials, 'POST',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/wecom-binding/authorize`,
    { expectedVersion: ready.json().connection.version })
  assert.equal(authorized.statusCode, 200, authorized.body)
  assert.equal(authorized.json().phase, 'authorized')
  assert.notEqual(authorized.json().canConfigureCredentials, true)

  const response = await adminRequest(ownerCredentials, 'POST',
    `/api/v1/workspaces/${owner.workspaceId}/connections/${connection.id}/wecom-binding/credentials`, {
      expectedVersion: authorized.json().connection.version,
      botId: approvedBotId,
      secret: testSecret,
    })
  assertProblem(response, 409, 'BINDING_CONFLICT')
  assert.equal(writerCalls, 0)
})

test('其他工作区与未配置的桥接锚点不能使用同一凭据写入器', async t => {
  let writerCalls = 0
  const fixture = await createFixture(t, { writeWeComCredentials: async () => { writerCalls += 1 } })
  const { access, adminRequest, db, owner, ownerCredentials } = fixture
  const otherWorkspace = access.workspaces.create(owner.userId, randomUUID(), {
    name: '不在企微签名 key 中的工作区',
  }).view
  const otherAnchor = access.connections.create(owner.userId, otherWorkspace.id, randomUUID(), {
    channel: 'wecom', label: '未配置锚点',
  }).view
  const otherTarget = access.connections.create(owner.userId, otherWorkspace.id, randomUUID(), {
    channel: 'wecom', label: '越界凭据目标',
  }).view
  const timestamp = fixture.clock
  db.prepare(`INSERT INTO wecom_bindings (
    connection_id, workspace_id, anchor_connection_id, revision, requested_by, phase, created_at, updated_at
  ) VALUES (?, ?, ?, 1, ?, 'awaiting_credentials', ?, ?)`)
    .run(otherTarget.id, otherWorkspace.id, otherAnchor.id, owner.userId, timestamp, timestamp)
  const path = `/api/v1/workspaces/${otherWorkspace.id}/connections/${otherTarget.id}/wecom-binding`
  const view = await adminRequest(ownerCredentials, 'GET', path)
  assert.equal(view.statusCode, 200, view.body)
  assert.notEqual(view.json().canConfigureCredentials, true)
  const response = await adminRequest(ownerCredentials, 'POST', `${path}/credentials`, {
    expectedVersion: otherTarget.version,
    botId: approvedBotId,
    secret: testSecret,
  })
  assertProblem(response, 409, 'BINDING_CONFLICT')
  assert.equal(writerCalls, 0)
})

test('v7 既有实例升级只把本机凭据管理权授予原初始化管理员', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-wecom-credential-migration-'))
  const db = openSQLite(path.join(directory, 'workbench.sqlite'))
  const backupsDir = path.join(directory, 'backups')
  t.after(async () => {
    if (db.isOpen) db.close()
    await rm(directory, { recursive: true, force: true })
  })
  await migrateDatabase(db, { backupsDir, migrations: schemaMigrations.slice(0, 7) })
  const owner = initializeInstance(db, {
    username: `wecom-v7-owner-${randomUUID().slice(0, 8)}`,
    passwordHash: hashPassword('test-only-v7-password'),
    workspaceName: 'v7 升级验证工作区',
  })
  const ordinary = createLocalAccount(db, {
    username: `wecom-v7-ordinary-${randomUUID().slice(0, 8)}`,
    passwordHash: hashPassword('test-only-v7-password'),
  })

  await migrateDatabase(db, { backupsDir, migrations: schemaMigrations })
  assert.equal(db.prepare('SELECT can_configure_local_wecom FROM users WHERE id = ?').get(owner.userId)
    .can_configure_local_wecom, 1)
  assert.equal(db.prepare('SELECT can_configure_local_wecom FROM users WHERE id = ?').get(ordinary.userId)
    .can_configure_local_wecom, 0)
  assert.equal(db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version,
    schemaMigrations.at(-1).version)
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAccessServices } from '../server/access/index.mjs'
import { createLocalHttp } from '../server/local/http.mjs'
import { createLocalAccount } from '../server/local/accounts.mjs'
import { hashPassword } from '../server/local/setup.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { migrateDatabase } from '../server/storage/migrate.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'

const minute = 60_000
const adminPassword = 'data-admin-test-password'
const managerPassword = 'data-manager-test-password'
const ordinaryPassword = 'data-ordinary-test-password'
const port = 43761
const authority = `127.0.0.1:${port}`
const origin = `http://${authority}`

function requestHeaders(session, extra = {}) {
  return {
    host: authority,
    origin,
    ...(session ? {
      cookie: session.cookie,
      'x-workbench-csrf': session.csrf,
    } : {}),
    ...extra,
  }
}

async function request(app, method, url, { session, body, headers } = {}) {
  const options = {
    method,
    url,
    headers: requestHeaders(session, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    }),
  }
  if (body !== undefined) options.payload = JSON.stringify(body)
  return app.inject(options)
}

async function login(app, username, password) {
  const response = await request(app, 'POST', '/api/v1/session', {
    body: { username, password },
  })
  assert.equal(response.statusCode, 200, response.body)
  const cookieHeader = response.headers['set-cookie']
  assert.ok(cookieHeader)
  return {
    cookie: Array.isArray(cookieHeader) ? cookieHeader[0].split(';')[0] : cookieHeader.split(';')[0],
    csrf: response.json().csrfToken,
  }
}

async function confirm(app, session, workspaceId, purpose, password) {
  const response = await request(app, 'POST', '/api/v1/session/reauth', {
    session,
    body: { workspaceId, purpose, password },
  })
  return response
}

function assertProblem(response, status, code) {
  assert.equal(response.statusCode, status, response.body)
  assert.equal(response.json().code, code, response.body)
}

async function addMessage(access, userId, workspaceId, text) {
  const receipt = access.messages.submit(userId, workspaceId, randomUUID(), { text })
  return receipt.messageId
}

test('P5-07 工作区数据管理复认证、导出范围、操作查询和到期失效', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-data-management-'))
  const databasePath = path.join(directory, 'workbench.sqlite')
  const backupsDir = path.join(directory, 'backups')
  let database
  let app

  t.after(async () => {
    if (app) await app.close()
    if (database?.isOpen) database.close()
    await rm(directory, { recursive: true, force: true })
  })

  database = openSQLite(databasePath)
  await migrateDatabase(database, { backupsDir })
  let clock = Date.now()
  const now = () => clock
  const admin = initializeInstance(database, {
    username: 'p507-data-admin',
    passwordHash: hashPassword(adminPassword),
    workspaceName: 'P5-07 工作区甲',
  })
  const access = createAccessServices(database, { now })
  const workspaceCreate = access.workspaces.create(admin.userId, randomUUID(), { name: 'P5-07 工作区乙' })
  const workspaceB = workspaceCreate.view.id

  const manager = createLocalAccount(database, {
    username: 'p507-data-manager', passwordHash: hashPassword(managerPassword), now,
  })
  const ordinary = createLocalAccount(database, {
    username: 'p507-data-ordinary', passwordHash: hashPassword(ordinaryPassword), now,
  })
  access.workspaces.putMember(admin.userId, admin.workspaceId, manager.userId, {
    expectedVersion: null,
    role: 'member',
    status: 'active',
    permissions: ['data:manage'],
  })
  access.workspaces.putMember(admin.userId, workspaceB, manager.userId, {
    expectedVersion: null,
    role: 'member',
    status: 'active',
    permissions: ['data:manage'],
  })
  access.workspaces.putMember(admin.userId, admin.workspaceId, ordinary.userId, {
    expectedVersion: null,
    role: 'member',
    status: 'active',
    permissions: [],
  })

  app = createLocalHttp({
    port,
    files: [],
    databaseReady: () => true,
    getAccess: () => access,
  })
  await app.ready()

  const adminSession = await login(app, 'p507-data-admin', adminPassword)
  const managerSession = await login(app, 'p507-data-manager', managerPassword)
  const managerSecondSession = await login(app, 'p507-data-manager', managerPassword)
  const ordinarySession = await login(app, 'p507-data-ordinary', ordinaryPassword)

  assertProblem(await confirm(app, ordinarySession, admin.workspaceId, 'data_export', ordinaryPassword),
    403, 'FORBIDDEN')
  assertProblem(await confirm(app, managerSession, admin.workspaceId, 'data_export', 'incorrect-password'),
    401, 'INVALID_CREDENTIALS')

  const expiredConfirmation = await confirm(app, managerSession, admin.workspaceId, 'data_export', managerPassword)
  assert.equal(expiredConfirmation.statusCode, 200, expiredConfirmation.body)
  clock += 5 * minute
  const expiredOperation = await request(app, 'POST', `/api/v1/workspaces/${admin.workspaceId}/data-exports`, {
    session: managerSession,
    headers: {
      'idempotency-key': randomUUID(),
      'x-workbench-confirmation': expiredConfirmation.json().confirmationToken,
    },
    body: { format: 'json' },
  })
  assertProblem(expiredOperation, 403, 'REAUTH_REQUIRED')

  const ownPrivateId = await addMessage(access, manager.userId, admin.workspaceId, 'manager private original')
  const ownSharedId = await addMessage(access, manager.userId, admin.workspaceId, 'manager shared original')
  access.messages.changeVisibility(manager.userId, admin.workspaceId, ownSharedId, {
    expectedVersion: 1,
    visibility: 'workspace',
  })
  const otherPrivateId = await addMessage(access, admin.userId, admin.workspaceId, 'admin private original')
  const otherSharedId = await addMessage(access, admin.userId, admin.workspaceId, 'admin shared original')
  access.messages.changeVisibility(admin.userId, admin.workspaceId, otherSharedId, {
    expectedVersion: 1,
    visibility: 'workspace',
  })
  const anotherWorkspaceId = await addMessage(access, manager.userId, workspaceB, 'workspace beta original')
  const manualItem = access.items.review(manager.userId, admin.workspaceId, ownPrivateId, randomUUID(), {
    decision: 'manual',
    expectedVersion: 1,
    item: {
      kind: 'todo',
      title: '导出核对事项',
      action: '核对留存导出内容',
      assignee: null,
      dueAt: null,
    },
  })

  const confirmation = await confirm(app, managerSession, admin.workspaceId, 'data_export', managerPassword)
  assert.equal(confirmation.statusCode, 200, confirmation.body)
  const confirmationToken = confirmation.json().confirmationToken
  const exportPath = `/api/v1/workspaces/${admin.workspaceId}/data-exports`
  const exportBody = { format: 'json' }
  const exportKey = randomUUID()
  const exportHeaders = {
    'idempotency-key': exportKey,
    'x-workbench-confirmation': confirmationToken,
  }

  const wrongSession = await request(app, 'POST', exportPath, {
    session: managerSecondSession,
    headers: exportHeaders,
    body: exportBody,
  })
  assertProblem(wrongSession, 403, 'REAUTH_REQUIRED')

  const wrongWorkspace = await request(app, 'POST', `/api/v1/workspaces/${workspaceB}/data-exports`, {
    session: managerSession,
    headers: { ...exportHeaders, 'idempotency-key': randomUUID() },
    body: exportBody,
  })
  assertProblem(wrongWorkspace, 403, 'REAUTH_REQUIRED')

  const wrongPurpose = await request(app, 'POST', `/api/v1/workspaces/${admin.workspaceId}/data-purges`, {
    session: managerSession,
    headers: { ...exportHeaders, 'idempotency-key': randomUUID() },
    body: { scope: 'workspace', confirmName: 'P5-07 工作区甲' },
  })
  assertProblem(wrongPurpose, 403, 'REAUTH_REQUIRED')

  const createdExport = await request(app, 'POST', exportPath, {
    session: managerSession,
    headers: exportHeaders,
    body: exportBody,
  })
  assert.equal(createdExport.statusCode, 202, createdExport.body)
  const pendingOperation = createdExport.json()
  assert.equal(pendingOperation.type, 'data_export')
  assert.equal(pendingOperation.state, 'queued')
  assert.equal(pendingOperation.result, null)
  assert.equal(createdExport.headers.location, pendingOperation.statusUrl)
  assert.equal(createdExport.headers['retry-after'], '2')

  const receiptsPath = `/api/v1/workspaces/${admin.workspaceId}/data-operations`
  const pendingReceipts = await request(app, 'GET', receiptsPath, { session: managerSecondSession })
  assert.equal(pendingReceipts.statusCode, 200, pendingReceipts.body)
  assert.deepEqual(pendingReceipts.json(), { export: pendingOperation, purge: null })
  const otherReceipts = await request(app, 'GET', receiptsPath, { session: adminSession })
  assert.equal(otherReceipts.statusCode, 200, otherReceipts.body)
  assert.deepEqual(otherReceipts.json(), { export: null, purge: null })

  const replayedExport = await request(app, 'POST', exportPath, {
    session: managerSession,
    headers: exportHeaders,
    body: exportBody,
  })
  assert.equal(replayedExport.statusCode, 200, replayedExport.body)
  assert.equal(replayedExport.json().id, pendingOperation.id)
  const reusedConfirmation = await request(app, 'POST', exportPath, {
    session: managerSession,
    headers: { ...exportHeaders, 'idempotency-key': randomUUID() },
    body: exportBody,
  })
  assertProblem(reusedConfirmation, 403, 'REAUTH_REQUIRED')
  assert.equal(access.data.processNext(), true)

  const exportStatus = await request(app, 'GET', pendingOperation.statusUrl, { session: managerSession })
  assert.equal(exportStatus.statusCode, 200, exportStatus.body)
  const completedExport = exportStatus.json()
  assert.equal(completedExport.id, pendingOperation.id)
  assert.equal(completedExport.type, 'data_export')
  assert.equal(completedExport.state, 'succeeded')
  assert.equal(completedExport.result.recordCount, 3)
  assert.ok(completedExport.result.downloadUrl)
  const completedReceipts = await request(app, 'GET', receiptsPath, { session: managerSecondSession })
  assert.equal(completedReceipts.statusCode, 200, completedReceipts.body)
  assert.deepEqual(completedReceipts.json(), { export: completedExport, purge: null })

  const deniedDownload = await request(app, 'GET', completedExport.result.downloadUrl, { session: adminSession })
  assertProblem(deniedDownload, 404, 'NOT_FOUND')

  const downloaded = await request(app, 'GET', completedExport.result.downloadUrl, { session: managerSession })
  assert.equal(downloaded.statusCode, 200, downloaded.body)
  assert.match(downloaded.headers['content-disposition'], /attachment; filename="message-workbench-export\.json"/u)
  const exportPayload = downloaded.json()
  const exportedRecords = exportPayload.records
  const exportedIds = exportedRecords.map(record => record.id)
  assert.ok(exportedIds.includes(ownPrivateId))
  assert.ok(exportedIds.includes(ownSharedId))
  assert.ok(exportedIds.includes(otherSharedId))
  assert.ok(!exportedIds.includes(otherPrivateId))
  assert.ok(!exportedIds.includes(anotherWorkspaceId))
  const exportedPrivate = exportedRecords.find(record => record.id === ownPrivateId)
  assert.equal(exportedPrivate.text, 'manager private original')
  assert.equal(exportedPrivate.item.id, manualItem.view.id)
  assert.ok(Array.isArray(exportedPrivate.history))
  assert.ok(Object.hasOwn(exportedPrivate, 'candidate'))

  const scopeConfirmation = await confirm(app, managerSession, admin.workspaceId, 'data_export', managerPassword)
  const scopeExport = await request(app, 'POST', exportPath, {
    session: managerSession,
    headers: {
      'idempotency-key': randomUUID(),
      'x-workbench-confirmation': scopeConfirmation.json().confirmationToken,
    },
    body: exportBody,
  })
  assert.equal(scopeExport.statusCode, 202, scopeExport.body)
  assert.equal(access.data.processNext(), true)
  const scopeOperation = scopeExport.json()
  const scopeOperationStatus = await request(app, 'GET', scopeOperation.statusUrl, { session: managerSession })
  assert.equal(scopeOperationStatus.statusCode, 200, scopeOperationStatus.body)
  assert.equal(scopeOperationStatus.json().state, 'succeeded')

  access.messages.changeVisibility(admin.userId, admin.workspaceId, otherSharedId, {
    expectedVersion: 2,
    visibility: 'private',
  })
  assertProblem(await request(app, 'GET', scopeOperationStatus.json().result.downloadUrl, {
    session: managerSession,
  }), 404, 'NOT_FOUND')

  const wideningConfirmation = await confirm(app, managerSession, admin.workspaceId, 'data_export', managerPassword)
  const wideningExport = await request(app, 'POST', exportPath, {
    session: managerSession,
    headers: {
      'idempotency-key': randomUUID(),
      'x-workbench-confirmation': wideningConfirmation.json().confirmationToken,
    },
    body: exportBody,
  })
  assert.equal(wideningExport.statusCode, 202, wideningExport.body)
  assert.equal(access.data.processNext(), true)
  const wideningOperation = await request(app, 'GET', wideningExport.json().statusUrl, { session: managerSession })
  assert.equal(wideningOperation.statusCode, 200, wideningOperation.body)
  assert.equal(wideningOperation.json().result.recordCount, 2)

  access.messages.changeVisibility(admin.userId, admin.workspaceId, otherPrivateId, {
    expectedVersion: 1,
    visibility: 'workspace',
  })
  assertProblem(await request(app, 'GET', wideningOperation.json().result.downloadUrl, {
    session: managerSession,
  }), 404, 'NOT_FOUND')

  const expiringConfirmation = await confirm(app, managerSession, admin.workspaceId, 'data_export', managerPassword)
  const expiringExport = await request(app, 'POST', exportPath, {
    session: managerSession,
    headers: {
      'idempotency-key': randomUUID(),
      'x-workbench-confirmation': expiringConfirmation.json().confirmationToken,
    },
    body: exportBody,
  })
  assert.equal(expiringExport.statusCode, 202, expiringExport.body)
  assert.equal(access.data.processNext(), true)
  const expiringOperation = await request(app, 'GET', expiringExport.json().statusUrl, { session: managerSession })
  assert.equal(expiringOperation.statusCode, 200, expiringOperation.body)
  const expiringDownloadUrl = expiringOperation.json().result.downloadUrl
  assert.ok(expiringDownloadUrl)
  assert.equal((await request(app, 'GET', expiringDownloadUrl, { session: managerSession })).statusCode, 200)

  clock += 15 * minute - 1
  access.data.expireStaging()
  assert.equal((await request(app, 'GET', expiringDownloadUrl, { session: managerSession })).statusCode, 200)
  clock += 1
  access.data.expireStaging()
  assertProblem(await request(app, 'GET', expiringDownloadUrl, {
    session: managerSession,
  }), 404, 'NOT_FOUND')

  const purgeConfirmation = await confirm(app, managerSession, admin.workspaceId, 'data_purge', managerPassword)
  assert.equal(purgeConfirmation.statusCode, 200, purgeConfirmation.body)
  const purgeToken = purgeConfirmation.json().confirmationToken
  const purgePath = `/api/v1/workspaces/${admin.workspaceId}/data-purges`
  const wrongName = await request(app, 'POST', purgePath, {
    session: managerSession,
    headers: {
      'idempotency-key': randomUUID(),
      'x-workbench-confirmation': purgeToken,
    },
    body: { scope: 'workspace', confirmName: 'P5-07 工作区甲 ' },
  })
  assertProblem(wrongName, 422, 'INVALID_INPUT')

  const purgeBody = { scope: 'workspace', confirmName: 'P5-07 工作区甲' }
  const interruptedPurge = await request(app, 'POST', purgePath, {
    session: managerSession,
    headers: { 'idempotency-key': randomUUID(), 'x-workbench-confirmation': purgeToken },
    body: purgeBody,
  })
  assert.equal(interruptedPurge.statusCode, 202)
  database.exec(`
    CREATE TEMP TRIGGER injected_purge_failure BEFORE DELETE ON raw_messages
    BEGIN SELECT RAISE(ABORT, 'test-only cleanup failure'); END;
  `)
  assert.equal(access.data.processNext(), true)
  database.exec('DROP TRIGGER injected_purge_failure')
  const failedPurge = await request(app, 'GET', interruptedPurge.json().statusUrl, { session: managerSession })
  assert.equal(failedPurge.json().state, 'failed')
  assert.equal(failedPurge.json().problem.code, 'INTERNAL_ERROR')
  assert.equal(database.prepare('SELECT count(*) AS count FROM cleared_sources').get().count, 0)
  assert.equal(database.prepare("SELECT count(*) AS count FROM audit_events WHERE action = 'data.purge'").get().count, 0)
  const findReviewRequest = database.prepare('SELECT 1 FROM request_idempotency WHERE workspace_scope = ? AND operation = ?')
  assert.ok(findReviewRequest.get(admin.workspaceId, `message.review:${ownPrivateId}`))
  assert.equal(access.messages.get(manager.userId, admin.workspaceId, ownPrivateId).item.id, manualItem.view.id)

  const staleConfirmation = await confirm(app, managerSession, admin.workspaceId, 'data_purge', managerPassword)
  assert.equal(staleConfirmation.statusCode, 200, staleConfirmation.body)
  const queuedConfirmation = await confirm(app, managerSession, admin.workspaceId, 'data_purge', managerPassword)
  assert.equal(queuedConfirmation.statusCode, 200, queuedConfirmation.body)
  const queuedPurge = await request(app, 'POST', purgePath, {
    session: managerSession,
    headers: {
      'idempotency-key': randomUUID(),
      'x-workbench-confirmation': queuedConfirmation.json().confirmationToken,
    },
    body: purgeBody,
  })
  assert.equal(queuedPurge.statusCode, 202, queuedPurge.body)

  const readMembershipVersion = () => database.prepare(
    'SELECT version FROM memberships WHERE workspace_id = ? AND user_id = ?',
  ).get(admin.workspaceId, manager.userId).version
  access.workspaces.putMember(admin.userId, admin.workspaceId, manager.userId, {
    expectedVersion: readMembershipVersion(),
    role: 'member',
    status: 'active',
    permissions: [],
  })
  assert.equal(access.data.processNext(), true)
  assert.equal(database.prepare('SELECT count(*) AS count FROM raw_messages WHERE workspace_id = ?')
    .get(admin.workspaceId).count, 4)
  const blockedPurge = await request(app, 'GET', queuedPurge.json().statusUrl, { session: adminSession })
  assert.equal(blockedPurge.statusCode, 200, blockedPurge.body)
  assert.equal(blockedPurge.json().state, 'blocked')
  assert.equal(blockedPurge.json().problem.code, 'AUTHORIZATION_CHANGED')

  access.workspaces.putMember(admin.userId, admin.workspaceId, manager.userId, {
    expectedVersion: readMembershipVersion(),
    role: 'member',
    status: 'active',
    permissions: ['data:manage'],
  })
  const staleConfirmationAttempt = await request(app, 'POST', purgePath, {
    session: managerSession,
    headers: {
      'idempotency-key': randomUUID(),
      'x-workbench-confirmation': staleConfirmation.json().confirmationToken,
    },
    body: purgeBody,
  })
  assertProblem(staleConfirmationAttempt, 403, 'REAUTH_REQUIRED')
  assert.equal(database.prepare('SELECT count(*) AS count FROM raw_messages WHERE workspace_id = ?')
    .get(admin.workspaceId).count, 4)

  const retryConfirmation = await confirm(app, managerSession, admin.workspaceId, 'data_purge', managerPassword)
  assert.equal(retryConfirmation.statusCode, 200, retryConfirmation.body)
  const correctNameKey = randomUUID()
  const purgeHeaders = {
    'idempotency-key': correctNameKey,
    'x-workbench-confirmation': retryConfirmation.json().confirmationToken,
  }
  const createdPurge = await request(app, 'POST', purgePath, {
    session: managerSession,
    headers: purgeHeaders,
    body: purgeBody,
  })
  assert.equal(createdPurge.statusCode, 202, createdPurge.body)
  const purgeOperation = createdPurge.json()
  assert.equal(purgeOperation.type, 'data_purge')
  assert.equal(purgeOperation.state, 'queued')
  const replayedPurge = await request(app, 'POST', purgePath, {
    session: managerSession,
    headers: purgeHeaders,
    body: purgeBody,
  })
  assert.equal(replayedPurge.statusCode, 200, replayedPurge.body)
  assert.equal(replayedPurge.json().id, purgeOperation.id)

  assert.equal(access.data.processNext(), true)
  const completedPurgeResponse = await request(app, 'GET', purgeOperation.statusUrl, { session: managerSession })
  assert.equal(completedPurgeResponse.statusCode, 200, completedPurgeResponse.body)
  const completedPurge = completedPurgeResponse.json()
  assert.equal(completedPurge.type, 'data_purge')
  assert.equal(completedPurge.state, 'succeeded')
  assert.equal(completedPurge.result.counts.rawMessages, 4)
  assert.ok(Number.isSafeInteger(completedPurge.result.auditId))
  assert.equal(completedPurge.result.backupReviewRequired, false)
  assert.equal(findReviewRequest.get(admin.workspaceId, `message.review:${ownPrivateId}`), undefined)
})

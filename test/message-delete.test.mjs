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

const port = 43819
const authority = `127.0.0.1:${port}`
const origin = `http://${authority}`
const password = 'message-delete-test-password'

function requestHeaders(session, { csrf = true, extra = {} } = {}) {
  return {
    host: authority,
    origin,
    ...(session ? {
      cookie: session.cookie,
      ...(csrf ? { 'x-workbench-csrf': session.csrf } : {}),
    } : {}),
    ...extra,
  }
}

async function request(app, method, url, { session, body, csrf = true, headers = {} } = {}) {
  const payloadHeaders = body === undefined ? {} : { 'content-type': 'application/json' }
  return app.inject({
    method,
    url,
    headers: requestHeaders(session, { csrf, extra: { ...payloadHeaders, ...headers } }),
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  })
}

async function login(app, username) {
  const response = await request(app, 'POST', '/api/v1/session', {
    body: { username, password },
  })
  assert.equal(response.statusCode, 200, response.body)
  const cookieHeader = response.headers['set-cookie']
  const cookie = Array.isArray(cookieHeader) ? cookieHeader[0] : cookieHeader
  return { cookie: cookie.split(';', 1)[0], csrf: response.json().csrfToken }
}

function assertProblem(response, status, code) {
  assert.equal(response.statusCode, status, response.body)
  assert.equal(response.json().code, code, response.body)
}

test('本人消息删除校验 CSRF 和双版本，并只清理关联数据、导出与来源重放键', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-message-delete-'))
  let database
  let app
  t.after(async () => {
    if (app) await app.close()
    if (database?.isOpen) database.close()
    await rm(directory, { recursive: true, force: true })
  })

  database = openSQLite(path.join(directory, 'workbench.sqlite'))
  await migrateDatabase(database, { backupsDir: path.join(directory, 'backups') })
  const owner = initializeInstance(database, {
    username: 'delete-owner', passwordHash: hashPassword(password), workspaceName: '消息删除工作区',
  })
  const other = createLocalAccount(database, {
    username: 'delete-other', passwordHash: hashPassword(password),
  })
  const access = createAccessServices(database)
  access.workspaces.putMember(owner.userId, owner.workspaceId, other.userId, {
    expectedVersion: null, role: 'member', status: 'active', permissions: [],
  })
  const otherWorkspaceId = access.workspaces.create(owner.userId, randomUUID(), { name: '其他工作区' }).view.id
  app = createLocalHttp({ port, files: [], databaseReady: () => true, getAccess: () => access })
  await app.ready()
  const ownerSession = await login(app, 'delete-owner')
  const otherSession = await login(app, 'delete-other')

  const key = randomUUID()
  const { messageId } = access.messages.submit(owner.userId, owner.workspaceId, key, { text: '待删除原文' })
  const rawId = database.prepare('SELECT raw_id FROM messages WHERE id = ?').get(messageId).raw_id
  const reviewed = access.items.review(owner.userId, owner.workspaceId, messageId, randomUUID(), {
    decision: 'manual',
    expectedVersion: 1,
    item: { kind: 'notification', title: '待删除通知', summary: '删除范围回归测试', priority: 'P2' },
  }).view
  access.items.markReading(owner.userId, owner.workspaceId, reviewed.id, { read: true })
  database.prepare(`INSERT INTO item_candidates (id, workspace_id, message_id, evidence_json, reasons_json)
    VALUES (?, ?, ?, '[]', '[]')`).run(randomUUID(), owner.workspaceId, messageId)
  database.prepare('INSERT INTO extractions (raw_id, content_json) VALUES (?, ?)')
    .run(rawId, JSON.stringify({ draft: '合成草案' }))
  database.prepare(`INSERT INTO extraction_jobs (id, workspace_id, raw_id, available_at)
    VALUES (?, ?, ?, ?)`).run(randomUUID(), owner.workspaceId, rawId, Date.now())
  const legacyKey = ['legacy-space', 'web', 'legacy-connection', 'legacy-conversation', 'legacy-message']
  database.prepare(`INSERT INTO m0_import_sources (
    legacy_workspace_id, legacy_channel_id, legacy_connection_id, legacy_conversation_id,
    legacy_external_message_id, workspace_id, message_id, imported_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(...legacyKey, owner.workspaceId, messageId, Date.now())

  const sharedId = access.messages.submit(owner.userId, owner.workspaceId, randomUUID(), { text: '他人不能删除的共享原文' }).messageId
  access.messages.changeVisibility(owner.userId, owner.workspaceId, sharedId, {
    expectedVersion: 1, visibility: 'workspace',
  })
  const deletePath = `/api/v1/workspaces/${owner.workspaceId}/messages/${messageId}`
  const deleteBody = { expectedVersion: 2, expectedItemVersion: reviewed.version }

  assertProblem(await request(app, 'DELETE', deletePath, { session: ownerSession, body: deleteBody, csrf: false }),
    403, 'CSRF_FAILED')
  assertProblem(await request(app, 'DELETE', deletePath, {
    session: ownerSession, body: { expectedVersion: deleteBody.expectedVersion },
  }), 422, 'INVALID_INPUT')
  assertProblem(await request(app, 'DELETE', deletePath, {
    session: ownerSession, body: { ...deleteBody, expectedVersion: 1 },
  }), 409, 'VERSION_CONFLICT')
  assertProblem(await request(app, 'DELETE', deletePath, {
    session: ownerSession, body: { ...deleteBody, expectedItemVersion: reviewed.version + 1 },
  }), 409, 'VERSION_CONFLICT')
  assertProblem(await request(app, 'DELETE', `/api/v1/workspaces/${owner.workspaceId}/messages/${sharedId}`, {
    session: otherSession, body: { expectedVersion: 2, expectedItemVersion: null },
  }), 403, 'FORBIDDEN')
  assert.equal(access.messages.get(owner.userId, owner.workspaceId, messageId).text, '待删除原文')

  database.exec(`CREATE TEMP TRIGGER injected_message_delete_failure BEFORE DELETE ON raw_messages
    BEGIN SELECT RAISE(ABORT, 'injected message delete failure'); END`)
  assert.throws(() => access.data.deleteMessage(owner.userId, owner.workspaceId, messageId, deleteBody), {
    code: 'ERR_SQLITE_ERROR',
  })
  database.exec('DROP TRIGGER injected_message_delete_failure')
  assert.equal(access.messages.get(owner.userId, owner.workspaceId, messageId).text, '待删除原文')
  assert.equal(database.prepare('SELECT count(*) AS count FROM cleared_sources').get().count, 0)
  assert.equal(database.prepare(`SELECT count(*) AS count FROM audit_events
    WHERE action = 'message.delete'`).get().count, 0)

  const insertExport = (id, workspaceId, records, state = 'succeeded') => {
    const hash = 'a'.repeat(64)
    database.prepare(`INSERT INTO data_operations (
      id, workspace_id, actor_user_id, type, state, membership_version, workspace_version,
      session_hash, confirmation_hash, created_at, updated_at
    ) VALUES (?, ?, ?, 'data_export', ?, 1, 1, ?, ?, ?, ?)`)
      .run(id, workspaceId, owner.userId, state, hash, hash, Date.now(), Date.now())
    if (state === 'succeeded') {
      database.prepare('INSERT INTO data_exports (operation_id, payload, expires_at) VALUES (?, ?, ?)')
        .run(id, JSON.stringify({ records }), Date.now() + 60_000)
    }
  }
  const matchingExportId = randomUUID()
  const unrelatedExportId = randomUUID()
  const crossWorkspaceExportId = randomUUID()
  const queuedExportId = randomUUID()
  insertExport(matchingExportId, owner.workspaceId, [{ id: messageId }])
  insertExport(unrelatedExportId, owner.workspaceId, [{ id: sharedId }])
  insertExport(crossWorkspaceExportId, otherWorkspaceId, [{ id: messageId }])
  insertExport(queuedExportId, owner.workspaceId, [], 'queued')

  const deleteStartedAt = Date.now()
  const deleted = await request(app, 'DELETE', deletePath, { session: ownerSession, body: deleteBody })
  const deleteFinishedAt = Date.now()
  assert.equal(deleted.statusCode, 204, deleted.body)
  assert.equal(deleted.body, '')
  assert.equal(database.prepare('SELECT 1 FROM raw_messages WHERE id = ?').get(rawId), undefined)
  assert.equal(database.prepare('SELECT 1 FROM messages WHERE id = ?').get(messageId), undefined)
  assert.equal(database.prepare('SELECT 1 FROM ingress_receipts WHERE message_id = ?').get(messageId), undefined)
  assert.equal(database.prepare('SELECT 1 FROM items WHERE id = ?').get(reviewed.id), undefined)
  assert.equal(database.prepare('SELECT 1 FROM item_user_states WHERE item_id = ?').get(reviewed.id), undefined)
  assert.equal(database.prepare('SELECT 1 FROM message_history WHERE message_id = ?').get(messageId), undefined)
  assert.equal(database.prepare('SELECT 1 FROM item_candidates WHERE message_id = ?').get(messageId), undefined)
  assert.equal(database.prepare('SELECT 1 FROM extraction_jobs WHERE raw_id = ?').get(rawId), undefined)
  assert.equal(database.prepare('SELECT 1 FROM extractions WHERE raw_id = ?').get(rawId), undefined)
  assert.equal(database.prepare('SELECT 1 FROM m0_import_sources WHERE message_id = ?').get(messageId), undefined)
  assert.equal(database.prepare('SELECT 1 FROM data_exports WHERE operation_id = ?').get(matchingExportId), undefined)
  assert.ok(database.prepare('SELECT 1 FROM data_exports WHERE operation_id = ?').get(unrelatedExportId))
  assert.ok(database.prepare('SELECT 1 FROM data_exports WHERE operation_id = ?').get(crossWorkspaceExportId))
  assert.equal(database.prepare('SELECT state FROM data_operations WHERE id = ?').get(queuedExportId).state, 'queued')
  assert.throws(() => access.messages.get(owner.userId, owner.workspaceId, messageId), { code: 'NOT_FOUND' })
  assert.throws(() => access.messages.submit(owner.userId, owner.workspaceId, key, { text: '待删除原文' }),
    { code: 'SOURCE_CLEARED' })
  const sourceTombstone = database.prepare('SELECT expires_at FROM cleared_sources').get()
  assert.ok(sourceTombstone.expires_at >= deleteStartedAt + 30 * 24 * 60 * 60 * 1000 - 1_000)
  assert.ok(sourceTombstone.expires_at <= deleteFinishedAt + 30 * 24 * 60 * 60 * 1000 + 1_000)
  const audit = database.prepare(`SELECT actor_user_id, subject_id, details_json FROM audit_events
    WHERE workspace_id = ? AND action = 'message.delete'`).get(owner.workspaceId)
  assert.equal(audit.actor_user_id, owner.userId)
  assert.equal(audit.subject_id, messageId)
  assert.ok(!audit.details_json.includes('待删除原文'))
  assert.ok(!audit.details_json.includes(key))

  const noItemKey = randomUUID()
  const noItemId = access.messages.submit(owner.userId, owner.workspaceId, noItemKey, { text: '无派生事项原文' }).messageId
  const noItem = await request(app, 'DELETE', `/api/v1/workspaces/${owner.workspaceId}/messages/${noItemId}`, {
    session: ownerSession, body: { expectedVersion: 1, expectedItemVersion: null },
  })
  assert.equal(noItem.statusCode, 204, noItem.body)
  assert.throws(() => access.messages.submit(owner.userId, owner.workspaceId, noItemKey, { text: '无派生事项原文' }),
    { code: 'SOURCE_CLEARED' })
})

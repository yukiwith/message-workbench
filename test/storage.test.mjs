import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAccessServices } from '../server/access/index.mjs'
import { fixtureAdapters, fixtureConnections, wecomEvent } from '../server/channels/fixtures.mjs'
import { createWorkbench, openWorkbench } from '../server/core/workbench.mjs'
import { createExtractionQueue } from '../server/storage/extraction-queue.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { MaintenanceError, migrateDatabase, schemaMigrations } from '../server/storage/migrate.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'

const releaseDraft = {
  kind: 'todo',
  title: '修复发布构建',
  action: '补上配置文件并重跑构建',
  quote: '补上配置文件并重跑构建',
  dueAt: '2026-12-15T10:00:00.000Z',
}

async function openTestStore(t, migrations = schemaMigrations) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-storage-'))
  const databasePath = path.join(directory, 'workbench.sqlite')
  const backupsDir = path.join(directory, 'backups')
  let database

  t.after(async () => {
    if (database?.isOpen) database.close()
    await rm(directory, { recursive: true, force: true })
  })

  database = openSQLite(databasePath)
  await migrateDatabase(database, { backupsDir, migrations })
  const { userId, workspaceId } = initializeInstance(database, {
    username: 'storage-test-admin',
    passwordHash: 'test-only-placeholder',
    workspaceName: '持久化验证工作区',
  })

  const connections = fixtureConnections.map(connection => ({ ...connection, workspaceId }))
  const createInbox = (extractionQueue = createExtractionQueue(database)) => createWorkbench(database, {
    adapters: fixtureAdapters,
    connections,
    extractionQueue,
  })

  return {
    directory,
    databasePath,
    backupsDir,
    userId,
    workspaceId,
    get database() {
      return database
    },
    createInbox,
    async reopen() {
      if (database?.isOpen) database.close()
      database = openSQLite(databasePath)
      await migrateDatabase(database, { backupsDir })
      return database
    },
  }
}

function tableRows(database, table, columns) {
  return database.prepare(`SELECT ${columns} FROM ${table} ORDER BY 1`).all().map(row => ({ ...row }))
}

test('磁盘 SQLite 完成当前迁移后，M0 原文和整理跨重开保留且重复收件不入第二条', async t => {
  const store = await openTestStore(t)
  const inbox = store.createInbox()
  const first = inbox.receive('wecom-demo', wecomEvent)

  assert.equal(first.inserted, true)
  assert.equal(inbox.applyExtraction(store.workspaceId, first.rawId, releaseDraft).inserted, true)
  assert.deepEqual(inbox.listInbox(store.workspaceId).map(({ rawId, originalText, result }) => ({
    rawId,
    originalText,
    result,
  })), [{ rawId: first.rawId, originalText: wecomEvent.content, result: releaseDraft }])
  assert.equal(store.database.prepare('SELECT count(*) AS count FROM raw_messages').get().count, 1)
  assert.equal(store.database.prepare('SELECT count(*) AS count FROM extraction_jobs').get().count, 1)
  const expectedMigrations = schemaMigrations.map(migration => ({
    version: migration.version,
    name: migration.name,
    checksum: createHash('sha256')
      .update(migration.sql.replaceAll('\r\n', '\n'))
      .digest('hex'),
  }))
  assert.deepEqual(tableRows(store.database, 'schema_migrations', 'version, name, checksum'), expectedMigrations)
  assert.equal(expectedMigrations[0].version, 1)
  assert.equal(expectedMigrations[0].checksum,
    'ce30eb597f7df5c739d71c8a714f5467a3b24041377720bec30ced0ccd238835')

  await store.reopen()
  const restartedInbox = store.createInbox()
  const duplicate = restartedInbox.receive('wecom-demo', wecomEvent)

  assert.deepEqual(duplicate, { ...first, inserted: false })
  assert.equal(store.database.prepare('SELECT count(*) AS count FROM raw_messages').get().count, 1)
  assert.equal(store.database.prepare('SELECT count(*) AS count FROM extraction_jobs').get().count, 1)
  assert.deepEqual(restartedInbox.listInbox(store.workspaceId).map(({ rawId, originalText, result }) => ({
    rawId,
    originalText,
    result,
  })), [{ rawId: first.rawId, originalText: wecomEvent.content, result: releaseDraft }])
})

test('迁移后的文件库启用 WAL、FULL、外键和有限的写锁等待', async t => {
  const store = await openTestStore(t)
  const database = store.database

  assert.equal(database.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  assert.equal(database.prepare('PRAGMA synchronous').get().synchronous, 2)
  assert.equal(database.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
  assert.equal(database.prepare('PRAGMA busy_timeout').get().timeout, 1000)
  assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])

  const violation = database.prepare(`
    INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, 'member')
  `)
  assert.throws(() => violation.run('missing-workspace', 'missing-user'), /FOREIGN KEY/)
})

test('入队失败会回滚同一事务中新写入的原文', async t => {
  const store = await openTestStore(t)
  const inbox = store.createInbox({
    enqueue() {
      throw new Error('injected enqueue failure')
    },
  })

  assert.throws(() => inbox.receive('wecom-demo', wecomEvent), /injected enqueue failure/)
  assert.equal(store.database.prepare('SELECT count(*) AS count FROM raw_messages').get().count, 0)
  assert.equal(store.database.prepare('SELECT count(*) AS count FROM extraction_jobs').get().count, 0)
  assert.deepEqual(inbox.listInbox(store.workspaceId), [])
})

test('任务租约到期重领后更换令牌，旧代次回写回滚且新租约可完成', async t => {
  const store = await openTestStore(t)
  let queue = createExtractionQueue(store.database)
  let inbox = store.createInbox(queue)
  const receipt = inbox.receive('wecom-demo', wecomEvent)
  const firstLease = queue.claim({ leaseMs: 100, now: Date.now() })

  assert.ok(firstLease)
  assert.equal(firstLease.generation, 1)
  await store.reopen()
  queue = createExtractionQueue(store.database)
  inbox = store.createInbox(queue)
  assert.equal(queue.claim({ leaseMs: 30_000, now: firstLease.leaseExpiresAt - 1 }), null)
  const secondLease = queue.claim({ leaseMs: 30_000, now: firstLease.leaseExpiresAt })
  assert.ok(secondLease)
  assert.equal(secondLease.id, firstLease.id)
  assert.equal(secondLease.generation, 2)
  assert.notEqual(secondLease.leaseToken, firstLease.leaseToken)

  assert.throws(
    () => inbox.applyExtraction(store.workspaceId, receipt.rawId, releaseDraft, { lease: firstLease }),
    /整理任务租约已失效/,
  )
  assert.equal(store.database.prepare('SELECT count(*) AS count FROM extractions').get().count, 0)
  assert.equal(inbox.listInbox(store.workspaceId)[0].originalText, wecomEvent.content)
  assert.equal(inbox.listInbox(store.workspaceId)[0].result, null)
  const runningJob = store.database.prepare(`
    SELECT state, generation, lease_token, lease_expires_at FROM extraction_jobs WHERE id = ?
  `).get(firstLease.id)
  assert.equal(runningJob.state, 'running')
  assert.equal(runningJob.generation, secondLease.generation)
  assert.equal(runningJob.lease_token, secondLease.leaseToken)
  assert.equal(runningJob.lease_expires_at, secondLease.leaseExpiresAt)

  const applied = inbox.applyExtraction(store.workspaceId, receipt.rawId, releaseDraft, { lease: secondLease })
  assert.equal(applied.inserted, true)
  assert.deepEqual(inbox.listInbox(store.workspaceId)[0].result, releaseDraft)
  const completedJob = store.database.prepare(
    'SELECT state, generation, lease_token FROM extraction_jobs WHERE id = ?',
  ).get(firstLease.id)
  assert.equal(completedJob.state, 'completed')
  assert.equal(completedJob.generation, 2)
  assert.equal(completedJob.lease_token, null)

  await store.reopen()
  queue = createExtractionQueue(store.database)
  inbox = store.createInbox(queue)
  assert.equal(queue.claim({ leaseMs: 1000 }), null)
  assert.deepEqual(inbox.listInbox(store.workspaceId)[0].result, releaseDraft)
})

test('模拟升级失败时回滚结构与版本账本，保留快照并允许安全重试', async t => {
  const store = await openTestStore(t)
  const userBefore = store.database.prepare('SELECT id, username FROM users').get()
  const schemaBefore = tableRows(store.database,
    'sqlite_schema', 'type, name, sql',
  )
  const ledgerBefore = tableRows(store.database, 'schema_migrations', 'version, name, checksum, applied_at')
  const failure = {
    version: schemaMigrations.length + 1,
    name: 'storage-test-failing-upgrade',
    sql: "ALTER TABLE users ADD COLUMN migration_marker TEXT NOT NULL DEFAULT 'upgraded';",
    verify() {
      throw new Error('injected migration verification failure')
    },
  }

  await assert.rejects(
    migrateDatabase(store.database, { backupsDir: store.backupsDir, migrations: [...schemaMigrations, failure] }),
    error => error instanceof MaintenanceError && new RegExp(`数据库迁移 v${failure.version} 失败`).test(error.message),
  )
  assert.deepEqual(tableRows(store.database, 'sqlite_schema', 'type, name, sql'), schemaBefore)
  assert.deepEqual(tableRows(store.database, 'schema_migrations', 'version, name, checksum, applied_at'), ledgerBefore)
  assert.deepEqual(store.database.prepare('SELECT id, username FROM users').get(), userBefore)
  assert.equal(store.database.prepare('PRAGMA table_info(users)').all().some(column => column.name === 'migration_marker'), false)

  const snapshotDirectories = await readdir(store.backupsDir)
  assert.equal(snapshotDirectories.length, 1)
  const snapshotPath = path.join(store.backupsDir, snapshotDirectories[0], 'workbench.sqlite')
  const snapshot = openSQLite(snapshotPath)
  try {
    assert.deepEqual(tableRows(snapshot, 'schema_migrations', 'version, name, checksum, applied_at'), ledgerBefore)
    assert.deepEqual(snapshot.prepare('SELECT id, username FROM users').get(), userBefore)
    assert.equal(snapshot.prepare('PRAGMA table_info(users)').all().some(column => column.name === 'migration_marker'), false)
  } finally {
    snapshot.close()
  }

  const successfulUpgrade = {
    ...failure,
    name: 'storage-test-successful-upgrade',
    verify(database) {
      assert.equal(database.prepare('SELECT migration_marker FROM users').get().migration_marker, 'upgraded')
    },
  }
  const version = await migrateDatabase(store.database, {
    backupsDir: store.backupsDir,
    migrations: [...schemaMigrations, successfulUpgrade],
  })
  assert.equal(version, failure.version)
  assert.equal(store.database.prepare('SELECT migration_marker FROM users').get().migration_marker, 'upgraded')
  assert.equal(store.database.prepare('SELECT count(*) AS count FROM schema_migrations WHERE version = ?').get(failure.version).count, 1)

  assert.equal(await migrateDatabase(store.database, {
    backupsDir: store.backupsDir,
    migrations: [...schemaMigrations, successfulUpgrade],
  }), failure.version)
  assert.equal(store.database.prepare('SELECT count(*) AS count FROM schema_migrations WHERE version = ?').get(failure.version).count, 1)
  assert.equal((await readdir(store.backupsDir)).length, 2)
})

test('v3 升级保留原文与成员历史，旧相对日期仍能进入人工复核', async t => {
  const store = await openTestStore(t, schemaMigrations.slice(0, 3))
  const { userId, workspaceId } = store
  const text = '请明天 18:00 确认结果。'
  const raw = store.database.prepare(`
    INSERT INTO raw_messages (workspace_id, channel_id, connection_id, conversation_id, external_message_id, sender_id, original_text)
    VALUES (?, 'web', 'web', ?, 'v3-submission', ?, ?)
  `).run(workspaceId, userId, userId, text)
  store.database.prepare(`
    INSERT INTO messages (id, workspace_id, raw_id, owner_user_id, parse_time_zone)
    VALUES ('v3-message', ?, ?, ?, 'Asia/Shanghai')
  `).run(workspaceId, raw.lastInsertRowid, userId)
  store.database.prepare(`
    INSERT INTO message_history (id, workspace_id, message_id, actor_user_id, private_user_id, action, changed_fields_json, version, at)
    VALUES ('v3-history', ?, 'v3-message', ?, NULL, 'message.received', '[]', 1, 1760000000000)
  `).run(workspaceId, userId)

  const database = await store.reopen()
  const { messages } = createAccessServices(database)
  const detail = messages.get(userId, workspaceId, 'v3-message')
  assert.equal(detail.text, text)
  assert.equal(detail.version, 1)
  assert.equal(detail.reviewReason, 'AMBIGUOUS_TIME')
  const history = messages.history(userId, workspaceId, detail.id).items
  assert.equal(history[0].id, 'v3-history')
  assert.deepEqual(history[0].actor, { type: 'user', id: userId, displayName: 'storage-test-admin' })
  assert.match((await readdir(store.backupsDir))[0], /^schema-v3-/u)
})

test('首启拒绝无迁移记录的 M0 文件并保留原数据', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-legacy-'))
  const databasePath = path.join(directory, 'workbench.sqlite')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const original = openWorkbench({ databasePath, adapters: fixtureAdapters, connections: fixtureConnections })
  try {
    original.receive('wecom-demo', wecomEvent)
  } finally {
    original.close()
  }
  const bytes = await readFile(databasePath)

  const db = openSQLite(databasePath)
  try {
    await assert.rejects(migrateDatabase(db, { backupsDir: path.join(directory, 'backups') }), /无法识别数据库版本/)
  } finally {
    db.close()
  }
  assert.deepEqual(await readFile(databasePath), bytes)

  const reopened = openWorkbench({ databasePath, adapters: fixtureAdapters, connections: fixtureConnections })
  try {
    assert.equal(reopened.listInbox('demo')[0].originalText, wecomEvent.content)
  } finally {
    reopened.close()
  }
})

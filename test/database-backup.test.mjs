import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createAccessServices } from '../server/access/index.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { migrateDatabase, schemaMigrations } from '../server/storage/migrate.mjs'
import { inWriteTransaction, openSQLite } from '../server/storage/sqlite.mjs'
import { openDataDirectory } from '../server/local/directory.mjs'
import { sweepManagedBackups } from '../server/storage/managed-backups.mjs'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const cliPath = fileURLToPath(new URL('../server/cli.mjs', import.meta.url))
const startPath = fileURLToPath(new URL('../server/start.mjs', import.meta.url))
const appVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version
const testPasswordHash = 'test-only-placeholder'

async function createTempDirectory(t, prefix) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix))
  const cleanups = []
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup()
    await rm(directory, { recursive: true, force: true })
  })
  return {
    path: directory,
    cleanup(callback) {
      cleanups.push(callback)
    },
  }
}

function runCli(dataDir, args, { timeout = 30_000 } = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: projectRoot,
    env: { ...process.env, MESSAGE_WORKBENCH_DATA_DIR: dataDir },
    encoding: 'utf8',
    windowsHide: true,
    timeout,
  })
}

function runStart(dataDir) {
  return spawnSync(process.execPath, [startPath], {
    cwd: projectRoot,
    env: {
      ...process.env,
      MESSAGE_WORKBENCH_DATA_DIR: dataDir,
      MESSAGE_WORKBENCH_PORT: '49281',
    },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
  })
}

function readCommandJson(command) {
  assert.equal(command.error, undefined, command.error?.message)
  assert.equal(command.status, 0, `${command.stderr}\n${command.stdout}`)
  return JSON.parse(command.stdout)
}

async function createInitializedDatabase(dataDir, { migrations = schemaMigrations } = {}) {
  await mkdir(dataDir, { recursive: true })
  const databasePath = path.join(dataDir, 'workbench.sqlite')
  const database = openSQLite(databasePath)
  await migrateDatabase(database, { backupsDir: path.join(dataDir, 'backups'), migrations })
  const owner = initializeInstance(database, {
    username: `backup-owner-${randomUUID().slice(0, 8)}`,
    passwordHash: testPasswordHash,
    workspaceName: 'P5-08 合成工作区',
  })
  return { dataDir, databasePath, database, owner }
}

function auditThrough(database) {
  return database.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'audit_events'").get()?.seq ?? 0
}

function assertDatabaseIntegrity(database) {
  assert.equal(database.prepare('PRAGMA integrity_check(1)').get().integrity_check, 'ok')
  assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), [])
}

function seedChannelMessage(database, access, owner, connectionId, text) {
  const timestamp = Date.now()
  return inWriteTransaction(database, () => access.messages.storeChannelSource({
    workspaceId: owner.workspaceId,
    userId: owner.userId,
    channel: 'wecom',
    connectionId,
    conversationId: 'p5-08-private-conversation',
    sourceMessageId: randomUUID(),
    senderId: 'p5-08-owner',
    occurredAt: timestamp,
    text,
    timestamp,
  }))
}

function seedConnection(database, access, owner) {
  const connection = access.connections.create(owner.userId, owner.workspaceId, randomUUID(), {
    channel: 'wecom',
    label: 'P5-08 合成连接',
  }).view
  database.prepare(`
    UPDATE connections
    SET status = 'enabled', version = 7, authorization_version = 3,
        gateway_state = 'online', gateway_version = 'test-gateway',
        gateway_plugin_version = 'test-plugin', updated_at = ?
    WHERE id = ?
  `).run(Date.now(), connection.id)
  return { ...connection, version: 7, authorizationVersion: 3, status: 'enabled' }
}

function seedDeliveryStates(database, owner, connection, messageId) {
  const timestamp = Date.now()
  const sourceKey = () => randomBytes(32).toString('base64url')
  const eventIds = [randomUUID(), randomUUID()]
  const deliveryIds = [randomUUID(), randomUUID()]
  const events = database.prepare(`
    INSERT INTO bridge_events (
      id, workspace_id, connection_id, source_key, content_hash, disposition,
      message_id, query_user_id, received_at
    ) VALUES (?, ?, ?, ?, ?, 'stored', ?, NULL, ?)
  `)
  const deliveries = database.prepare(`
    INSERT INTO bridge_deliveries (
      id, event_id, authorization_version, conversation_id, sender_ref, member_user_id,
      purpose, reply_context_ref, reply_context_expires_at, state, attempt_count
    ) VALUES (?, ?, ?, ?, ?, ?, 'ack', ?, ?, ?, ?)
  `)

  for (let index = 0; index < eventIds.length; index++) {
    events.run(eventIds[index], owner.workspaceId, connection.id, sourceKey(), sourceKey(),
      messageId, timestamp + index)
    const state = index === 0 ? 'pending' : 'in_flight'
    deliveries.run(deliveryIds[index], eventIds[index], connection.authorizationVersion,
      'p5-08-private-conversation', 'p5-08-owner-ref', owner.userId, `p5-08-context-${index}`,
      timestamp + 60_000, state, index === 0 ? 0 : 1)
    if (state === 'in_flight') {
      database.prepare(`
        INSERT INTO bridge_delivery_attempts (
          delivery_id, attempt_id, sequence, issued_at, expires_at, state
        ) VALUES (?, ?, 1, ?, ?, 'in_flight')
      `).run(deliveryIds[index], randomUUID(), timestamp, timestamp + 60_000)
    }
  }
  return { pendingDeliveryId: deliveryIds[0], inFlightDeliveryId: deliveryIds[1] }
}

test('P5-08 CLI 备份从运行中的 WAL 生成一致性快照和状态记录', async t => {
  const temporary = await createTempDirectory(t, 'message-workbench-p508-backup-')
  const root = temporary.path
  const dataDir = path.join(root, 'source')
  const directoryLock = openDataDirectory(dataDir)
  temporary.cleanup(() => directoryLock.close())
  let database

  const fixture = await createInitializedDatabase(dataDir)
  database = fixture.database
  temporary.cleanup(() => database?.isOpen && database.close())
  const access = createAccessServices(database)
  const connection = seedConnection(database, access, fixture.owner)
  const messageId = seedChannelMessage(database, access, fixture.owner, connection.id,
    'P5-08 保持 WAL 中已提交的合成原文。')
  database.prepare(`
    INSERT INTO audit_events (workspace_id, actor_user_id, action, subject_id, details_json, created_at)
    VALUES (?, ?, 'p5_08_test', ?, '{}', ?)
  `).run(fixture.owner.workspaceId, fixture.owner.userId, messageId, Date.now())

  const databaseBefore = await readFile(fixture.databasePath)
  const walPath = `${fixture.databasePath}-wal`
  const walBefore = await readFile(walPath)
  const expectedInstanceId = database.prepare('SELECT id FROM workbench_instance WHERE singleton = 1').get().id
  const expectedAuditThrough = auditThrough(database)
  assert.ok(expectedAuditThrough > 0)

  database.exec('BEGIN IMMEDIATE')
  let backup
  try {
    database.prepare(`
      INSERT INTO raw_messages (
        workspace_id, channel_id, connection_id, conversation_id, external_message_id,
        sender_id, original_text, received_at
      ) VALUES (?, 'web', 'web', ?, ?, ?, 'uncommitted WAL test row', ?)
    `).run(fixture.owner.workspaceId, fixture.owner.userId, randomUUID(), fixture.owner.userId, Date.now())
    backup = readCommandJson(runCli(dataDir, ['db', 'backup']))
  } finally {
    if (database.isTransaction) database.exec('ROLLBACK')
  }

  assert.equal(backup.formatVersion, 1)
  assert.match(backup.snapshotId, /^snapshot-[0-9a-f-]{36}$/u)
  assert.equal(backup.instanceId, expectedInstanceId)
  assert.equal(backup.auditThrough, expectedAuditThrough)
  assert.equal(backup.appVersion, appVersion)
  assert.equal(backup.schemaVersion, schemaMigrations.at(-1).version)
  assert.equal(backup.integrity, 'ok')
  assert.equal(backup.foreignKeys, 'ok')
  assert.equal(backup.directory, path.join(dataDir, 'backups', backup.snapshotId))
  assert.equal(backup.databasePath, path.join(backup.directory, 'snapshot.sqlite'))

  const manifest = JSON.parse(await readFile(path.join(backup.directory, 'manifest.json'), 'utf8'))
  for (const field of [
    'formatVersion', 'snapshotId', 'instanceId', 'createdAt', 'auditThrough',
    'appVersion', 'schemaVersion', 'sha256', 'integrity',
  ]) {
    assert.equal(manifest[field], backup[field], `清单字段 ${field} 与命令结果一致`)
  }
  assert.match(backup.sha256, /^[a-f0-9]{64}$/u)
  assert.equal(backup.sha256,
    createHash('sha256').update(await readFile(backup.databasePath)).digest('hex'))

  const snapshot = openSQLite(backup.databasePath)
  try {
    assertDatabaseIntegrity(snapshot)
    assert.equal(auditThrough(snapshot), backup.auditThrough)
    assert.equal(snapshot.prepare('SELECT original_text FROM raw_messages').get().original_text,
      'P5-08 保持 WAL 中已提交的合成原文。')
    assert.equal(snapshot.prepare("SELECT count(*) AS count FROM raw_messages WHERE original_text = 'uncommitted WAL test row'")
      .get().count, 0)
  } finally {
    snapshot.close()
  }

  assert.deepEqual(await readFile(fixture.databasePath), databaseBefore)
  assert.deepEqual(await readFile(walPath), walBefore)
  const status = runCli(dataDir, ['db', 'status'])
  const databaseStatus = readCommandJson(status)
  assert.equal(databaseStatus.latestBackup.id, backup.snapshotId)
  assert.equal(databaseStatus.latestBackup.sha256, backup.sha256)
  assert.equal(databaseStatus.latestBackup.integrity, 'ok')

  const chosenDirectory = path.join(root, 'chosen-backup')
  const chosen = readCommandJson(runCli(dataDir, ['db', 'backup', '--out', chosenDirectory]))
  assert.equal(chosen.directory, chosenDirectory)
  assert.equal(chosen.databasePath, path.join(chosenDirectory, 'snapshot.sqlite'))
  assert.ok(await readFile(chosen.databasePath))
})

test('P5-08 恢复默认预演，应用到独立目录并隔离会话、连接和旧投递', async t => {
  const temporary = await createTempDirectory(t, 'message-workbench-p508-restore-')
  const root = temporary.path
  const sourceDir = path.join(root, 'source')
  const fixture = await createInitializedDatabase(sourceDir)
  let database = fixture.database
  temporary.cleanup(() => database?.isOpen && database.close())

  const access = createAccessServices(database)
  const connection = seedConnection(database, access, fixture.owner)
  const messageId = seedChannelMessage(database, access, fixture.owner, connection.id,
    '本机备份需要保留原文和复核事项。')
  const initialItem = access.items.review(fixture.owner.userId, fixture.owner.workspaceId,
    messageId, randomUUID(), {
      decision: 'manual',
      expectedVersion: 1,
      item: { kind: 'todo', title: '核对本机备份', action: '检查隔离恢复结果' },
    })
  const revisedItem = access.items.review(fixture.owner.userId, fixture.owner.workspaceId,
    messageId, randomUUID(), {
      decision: 'manual',
      expectedVersion: 2,
      expectedItemVersion: initialItem.view.version,
      item: { kind: 'todo', title: '复核隔离恢复', action: '检查原文、事项和历史版本' },
    })
  database.prepare(`
    INSERT INTO sessions (token_hash, user_id, created_at, idle_expires_at, absolute_expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(createHash('sha256').update(randomUUID()).digest('hex'), fixture.owner.userId,
    Date.now(), Date.now() + 60_000, Date.now() + 120_000)
  const deliveries = seedDeliveryStates(database, fixture.owner, connection, messageId)

  const backup = readCommandJson(runCli(sourceDir, ['db', 'backup']))
  const snapshotBytes = await readFile(backup.databasePath)
  const snapshot = openSQLite(backup.databasePath)
  let snapshotRows
  try {
    snapshotRows = Object.fromEntries(['raw_messages', 'messages', 'items', 'message_history'].map(table => [
      table,
      snapshot.prepare(`SELECT * FROM ${table} ORDER BY 1`).all(),
    ]))
  } finally {
    snapshot.close()
  }

  access.messages.submit(fixture.owner.userId, fixture.owner.workspaceId, randomUUID(), {
    text: '此条在快照后加入，只用于对照当前库差量。',
  })
  database.close()
  const sourceBytes = await readFile(fixture.databasePath)
  const targetDir = path.join(root, 'restored')
  const restoreArgs = [
    'db', 'restore', '--from', backup.directory, '--into', targetDir,
    '--current-db', fixture.databasePath,
  ]

  const preview = readCommandJson(runCli(sourceDir, restoreArgs))
  assert.equal(preview.mode, 'preview')
  assert.equal(preview.reviewRequired, true)
  assert.equal(preview.counts.rawMessages, 1)
  assert.equal(preview.current.counts.rawMessages, 2)
  assert.equal(await exists(targetDir), false)

  const writer = openDataDirectory(targetDir)
  try {
    const held = runCli(sourceDir, [...restoreArgs, '--apply'])
    assert.equal(held.status, 3, `${held.stderr}\n${held.stdout}`)
    assert.equal(await exists(path.join(targetDir, 'workbench.sqlite')), false)
  } finally {
    writer.close()
  }
  const applied = readCommandJson(runCli(sourceDir, [...restoreArgs, '--apply']))
  assert.equal(applied.mode, 'apply')
  assert.equal(applied.counts.rawMessages, 1)
  assert.equal(applied.counts.items, 1)
  assert.equal(applied.databasePath, path.join(targetDir, 'workbench.sqlite'))
  assert.equal(applied.restoreIsolation.snapshotId, backup.snapshotId)
  assert.equal(applied.changes.cancelledDeliveries, 1)
  assert.equal(applied.changes.unknownDeliveries, 1)
  assert.deepEqual(await readFile(fixture.databasePath), sourceBytes)
  assert.deepEqual(await readFile(backup.databasePath), snapshotBytes)

  const restored = openSQLite(applied.databasePath)
  try {
    assertDatabaseIntegrity(restored)
    for (const table of ['raw_messages', 'messages', 'items', 'message_history']) {
      assert.deepEqual(restored.prepare(`SELECT * FROM ${table} ORDER BY 1`).all(), snapshotRows[table],
        `恢复后的 ${table} 与一致性快照一致`)
    }
    assert.equal(restored.prepare('SELECT title FROM items').get().title, '复核隔离恢复')
    assert.equal(restored.prepare('SELECT count(*) AS count FROM sessions').get().count, 0)
    assert.equal(restored.prepare('SELECT status FROM connections WHERE id = ?').get(connection.id).status, 'disabled')
    assert.ok(restored.prepare('SELECT version FROM connections WHERE id = ?').get(connection.id).version > connection.version)
    assert.ok(restored.prepare('SELECT authorization_version FROM connections WHERE id = ?')
      .get(connection.id).authorization_version > connection.authorizationVersion)
    assert.equal(restored.prepare('SELECT state FROM bridge_deliveries WHERE id = ?')
      .get(deliveries.pendingDeliveryId).state, 'cancelled')
    assert.equal(restored.prepare('SELECT state FROM bridge_deliveries WHERE id = ?')
      .get(deliveries.inFlightDeliveryId).state, 'unknown')
    assert.equal(restored.prepare('SELECT state FROM bridge_delivery_attempts WHERE delivery_id = ?')
      .get(deliveries.inFlightDeliveryId).state, 'unknown')
  } finally {
    restored.close()
  }

  const status = readCommandJson(runCli(targetDir, ['db', 'status']))
  assert.equal(status.migrationStatus, 'current')
  assert.equal(status.restoreIsolation.snapshotId, backup.snapshotId)
  const start = runStart(targetDir)
  assert.equal(start.error, undefined, start.error?.message)
  assert.equal(start.status, 4, `${start.stderr}\n${start.stdout}`)
  assert.match(start.stderr, /恢复隔离/u)
})

test('P5-08 拒绝损坏清单、摘要和不兼容库，且恢复目标必须为空', async t => {
  const temporary = await createTempDirectory(t, 'message-workbench-p508-invalid-')
  const root = temporary.path
  const sourceDir = path.join(root, 'source')
  const fixture = await createInitializedDatabase(sourceDir)
  temporary.cleanup(() => fixture.database?.isOpen && fixture.database.close())
  const backup = readCommandJson(runCli(sourceDir, ['db', 'backup']))
  fixture.database.close()

  const invalidManifest = path.join(root, 'invalid-manifest')
  const invalidDigest = path.join(root, 'invalid-digest')
  const invalidSchema = path.join(root, 'invalid-schema')
  await cp(backup.directory, invalidManifest, { recursive: true })
  await cp(backup.directory, invalidDigest, { recursive: true })
  await cp(backup.directory, invalidSchema, { recursive: true })
  await writeFile(path.join(invalidManifest, 'manifest.json'), '{ invalid json\n')

  const digestManifestPath = path.join(invalidDigest, 'manifest.json')
  const digestManifest = JSON.parse(await readFile(digestManifestPath, 'utf8'))
  digestManifest.sha256 = '0'.repeat(64)
  await writeFile(digestManifestPath, `${JSON.stringify(digestManifest, null, 2)}\n`)

  const invalidDatabasePath = path.join(invalidSchema, 'snapshot.sqlite')
  await rm(invalidDatabasePath)
  const invalidDatabase = openSQLite(invalidDatabasePath)
  invalidDatabase.exec('CREATE TABLE unrelated_content (value TEXT NOT NULL) STRICT;')
  invalidDatabase.close()
  const schemaManifestPath = path.join(invalidSchema, 'manifest.json')
  const schemaManifest = JSON.parse(await readFile(schemaManifestPath, 'utf8'))
  schemaManifest.sha256 = createHash('sha256').update(await readFile(invalidDatabasePath)).digest('hex')
  await writeFile(schemaManifestPath, `${JSON.stringify(schemaManifest, null, 2)}\n`)

  for (const [name, snapshotDirectory] of [
    ['manifest', invalidManifest],
    ['digest', invalidDigest],
    ['schema', invalidSchema],
  ]) {
    const command = runCli(sourceDir, [
      'db', 'restore', '--from', snapshotDirectory, '--into', path.join(root, `target-${name}`),
    ])
    assert.equal(command.status, 4, `${name}: ${command.stderr}\n${command.stdout}`)
    assert.equal(await exists(path.join(root, `target-${name}`)), false)
  }

  const populatedTarget = path.join(root, 'populated-target')
  await mkdir(populatedTarget)
  await writeFile(path.join(populatedTarget, 'operator-file.txt'), 'preserve user files')
  const populated = runCli(sourceDir, [
    'db', 'restore', '--from', backup.directory, '--into', populatedTarget, '--apply',
  ])
  assert.notEqual(populated.status, 0, `${populated.stderr}\n${populated.stdout}`)
  assert.equal(await readFile(path.join(populatedTarget, 'operator-file.txt'), 'utf8'), 'preserve user files')

  const overlapping = runCli(sourceDir, [
    'db', 'restore', '--from', backup.directory, '--into', backup.directory,
  ])
  assert.equal(overlapping.status, 2, `${overlapping.stderr}\n${overlapping.stdout}`)
})

test('P5-08 拒绝对仍被实例锁占用的当前库做差量恢复', async t => {
  const temporary = await createTempDirectory(t, 'message-workbench-p508-current-lock-')
  const root = temporary.path
  const sourceDir = path.join(root, 'source')
  const fixture = await createInitializedDatabase(sourceDir)
  temporary.cleanup(() => fixture.database?.isOpen && fixture.database.close())
  const backup = readCommandJson(runCli(sourceDir, ['db', 'backup']))
  fixture.database.close()

  const directoryLock = openDataDirectory(sourceDir)
  temporary.cleanup(() => directoryLock.close())
  const targetDir = path.join(root, 'restore-target')
  const command = runCli(sourceDir, [
    'db', 'restore', '--from', backup.directory, '--into', targetDir,
    '--current-db', fixture.databasePath,
  ])
  assert.equal(command.status, 3, `${command.stderr}\n${command.stdout}`)
  assert.equal(await exists(targetDir), false)
})

test('P5-08 受管备份保留 14 天，只清理内容完整且无用户文件的到期快照', async t => {
  const temporary = await createTempDirectory(t, 'message-workbench-p508-retention-')
  const root = temporary.path
  const sourceDir = path.join(root, 'source')
  const fixture = await createInitializedDatabase(sourceDir)
  temporary.cleanup(() => fixture.database?.isOpen && fixture.database.close())

  const cleanExpired = readCommandJson(runCli(sourceDir, ['db', 'backup']))
  const userFileExpired = readCommandJson(runCli(sourceDir, ['db', 'backup']))
  const linkedExpired = readCommandJson(runCli(sourceDir, ['db', 'backup']))
  const recent = readCommandJson(runCli(sourceDir, ['db', 'backup']))
  const userSelected = readCommandJson(runCli(sourceDir, [
    'db', 'backup', '--out', path.join(root, 'user-selected-backup'),
  ]))
  const now = Date.now()
  const expiredAt = new Date(now - 14 * 24 * 60 * 60 * 1000 - 1).toISOString()

  for (const backup of [cleanExpired, userFileExpired, linkedExpired]) {
    const manifestPath = path.join(backup.directory, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    manifest.createdAt = expiredAt
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  }

  const userFile = path.join(userFileExpired.directory, 'operator-note.txt')
  await writeFile(userFile, '由操作者添加的文件应继续保留。')
  const externalDirectory = path.join(root, 'external')
  await mkdir(externalDirectory)
  await writeFile(path.join(externalDirectory, 'outside.txt'), '外部目录文件')
  await symlink(externalDirectory, path.join(linkedExpired.directory, 'external-link'),
    process.platform === 'win32' ? 'junction' : 'dir')

  const removed = sweepManagedBackups(path.join(sourceDir, 'backups'), now)
  assert.equal(removed, 1)
  assert.equal(await exists(cleanExpired.directory), false)
  assert.equal(await exists(userFileExpired.directory), true)
  assert.equal(await readFile(userFile, 'utf8'), '由操作者添加的文件应继续保留。')
  assert.equal(await exists(linkedExpired.directory), true)
  assert.equal(await readFile(path.join(externalDirectory, 'outside.txt'), 'utf8'), '外部目录文件')
  assert.equal(await exists(recent.directory), true)
  assert.equal(await exists(userSelected.directory), true)
})

test('P5-08 可将已初始化的旧结构快照分阶段迁移到隔离目录', async t => {
  const temporary = await createTempDirectory(t, 'message-workbench-p508-older-')
  const root = temporary.path
  const oldSchemaVersion = schemaMigrations.at(-1).version - 1
  const oldSource = await createInitializedDatabase(path.join(root, 'old-source'), {
    migrations: schemaMigrations.slice(0, oldSchemaVersion),
  })
  temporary.cleanup(() => oldSource.database?.isOpen && oldSource.database.close())
  const snapshotDirectory = path.join(root, 'older-snapshot')
  const backup = readCommandJson(runCli(oldSource.dataDir, [
    'db', 'backup', '--out', snapshotDirectory,
  ]))
  oldSource.database.close()

  const targetDir = path.join(root, 'restored-old')
  const command = readCommandJson(runCli(path.join(root, 'old-source'), [
    'db', 'restore', '--from', backup.directory, '--into', targetDir, '--apply',
  ]))
  assert.equal(command.mode, 'apply')
  const restored = openSQLite(path.join(targetDir, 'workbench.sqlite'))
  try {
    assertDatabaseIntegrity(restored)
    assert.equal(restored.prepare('SELECT max(version) AS version FROM schema_migrations').get().version,
      schemaMigrations.at(-1).version)
    assert.equal(restored.prepare('SELECT id FROM workbench_instance WHERE singleton = 1').get().id,
      backup.instanceId)
  } finally {
    restored.close()
  }
})

async function exists(location) {
  try {
    await stat(location)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

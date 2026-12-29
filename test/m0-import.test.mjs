import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAccessServices } from '../server/access/index.mjs'
import { fixtureAdapters, fixtureConnections, wecomEvent } from '../server/channels/fixtures.mjs'
import { createMessageSourceWriter } from '../server/core/messages.mjs'
import { openWorkbench } from '../server/core/workbench.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { migrateDatabase, schemaMigrations } from '../server/storage/migrate.mjs'
import { inWriteTransaction, openSQLite } from '../server/storage/sqlite.mjs'

const execFileAsync = promisify(execFile)
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cliPath = path.join(repositoryRoot, 'server', 'cli.mjs')

const legacyExtraction = {
  kind: 'todo',
  title: '修复发布构建',
  action: '补上配置文件并重跑构建',
  quote: '请在今天 18:00 前补上配置文件并重跑构建。',
  dueAt: '2026-12-15T10:00:00.000Z',
}

async function runCli(dataDirectory, args) {
  return execFileAsync(process.execPath, [cliPath, ...args], {
    cwd: repositoryRoot,
    env: { ...process.env, MESSAGE_WORKBENCH_DATA_DIR: dataDirectory },
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  })
}

async function assertCliExitCode(dataDirectory, args, exitCode) {
  await assert.rejects(runCli(dataDirectory, args), error => {
    assert.equal(error.code, exitCode)
    return true
  })
}

async function createFixture(t, { extraSenders = [] } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-m0-import-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const sourcePath = path.join(root, 'legacy-m0.sqlite')
  const dataDirectory = path.join(root, 'target-data')
  const databasePath = path.join(dataDirectory, 'workbench.sqlite')
  const backupsDirectory = path.join(dataDirectory, 'backups')
  const mappingPath = path.join(root, 'mapping.json')
  const connectionId = 'conn-m0-wecom'

  const legacy = openWorkbench({
    databasePath: sourcePath,
    adapters: fixtureAdapters,
    connections: fixtureConnections,
  })
  let firstRawId
  const extraRawIds = []
  try {
    const first = legacy.receive('wecom-demo', wecomEvent)
    firstRawId = first.rawId
    legacy.applyExtraction('demo', first.rawId, legacyExtraction)

    for (const [index, senderId] of extraSenders.entries()) {
      const received = legacy.receive('wecom-demo', {
        ...wecomEvent,
        id: `message-extra-${index + 1}`,
        member: senderId,
        content: `额外合成消息 ${index + 1}。`,
      })
      extraRawIds.push(received.rawId)
    }
  } finally {
    legacy.close()
  }

  await mkdir(dataDirectory, { recursive: true })
  const database = openSQLite(databasePath)
  let userId
  let workspaceId
  try {
    const migratedVersion = await migrateDatabase(database, { backupsDir: backupsDirectory })
    assert.equal(migratedVersion, schemaMigrations.at(-1).version, '测试目标库须为当前结构')
    ;({ userId, workspaceId } = initializeInstance(database, {
      username: 'm0-import-admin',
      passwordHash: 'synthetic-test-password-hash',
      workspaceName: 'M0 合成导入工作区',
    }))
    database.prepare(`
      INSERT INTO connections (
        id, workspace_id, channel, label, status, capabilities_json,
        created_at, updated_at
      ) VALUES (?, ?, 'wecom', 'M0 合成来源', 'disabled', '{}', ?, ?)
    `).run(connectionId, workspaceId, Date.now(), Date.now())
  } finally {
    database.close()
  }

  const mapping = {
    mappings: [{
      legacyWorkspaceId: 'demo',
      legacyChannel: 'wecom',
      legacyConnectionId: 'wecom-demo',
      legacySenderId: 'release-owner',
      workspaceId,
      connectionId,
      ownerUserId: userId,
    }],
  }
  await writeFile(mappingPath, JSON.stringify(mapping), 'utf8')

  return {
    root,
    sourcePath,
    dataDirectory,
    databasePath,
    backupsDirectory,
    mappingPath,
    connectionId,
    userId,
    workspaceId,
    firstRawId,
    extraRawIds,
    mapping,
  }
}

function purgeWorkspace(database, { userId, workspaceId, workspaceName }) {
  const access = createAccessServices(database)
  const sessionHash = createHash('sha256').update(randomUUID()).digest('hex')
  const createdAt = Date.now()
  database.prepare(`
    INSERT INTO sessions (token_hash, user_id, created_at, idle_expires_at, absolute_expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(sessionHash, userId, createdAt, createdAt + 30 * 60_000, createdAt + 12 * 60 * 60_000)
  const session = { user: { id: userId }, tokenHash: sessionHash }
  const confirmation = inWriteTransaction(database, () => access.data.confirm(session, workspaceId, 'data_purge'))
  const operation = access.data.createOperation(session, workspaceId, 'data_purge', randomUUID(),
    confirmation.confirmationToken, { scope: 'workspace', confirmName: workspaceName }).view
  assert.equal(operation.state, 'queued')
  assert.equal(access.data.processNext(), true)
  const completed = access.data.getOperation(userId, workspaceId, operation.id)
  assert.equal(completed.state, 'succeeded')
  return { access, operation: completed }
}

function readDatabase(databasePath) {
  return new DatabaseSync(databasePath, { readOnly: true })
}

function rowCount(database, table) {
  return database.prepare(`SELECT count(*) AS count FROM ${table}`).get().count
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function snapshotDatabaseFile(snapshotPath) {
  await access(snapshotPath)
  const snapshotStat = await stat(snapshotPath)
  if (snapshotStat.isFile()) return snapshotPath

  const entries = await readdir(snapshotPath, { withFileTypes: true })
  const databaseFile = entries.find(entry => entry.isFile() && entry.name.endsWith('.sqlite'))
  assert.ok(databaseFile, `快照目录中存在 SQLite 文件：${snapshotPath}`)
  return path.join(snapshotPath, databaseFile.name)
}

function assertDatabaseIntegrity(databasePath) {
  const database = readDatabase(databasePath)
  try {
    assert.equal(database.prepare('PRAGMA integrity_check(1)').get().integrity_check, 'ok')
    assert.equal(database.prepare('PRAGMA foreign_key_check').all().length, 0)
  } finally {
    database.close()
  }
}

function importArgs(fixture, withApply = false) {
  return [
    'db', 'import-m0',
    '--source', fixture.sourcePath,
    '--mapping', fixture.mappingPath,
    ...(withApply ? ['--apply'] : []),
  ]
}

async function readTargetState(fixture) {
  const database = readDatabase(fixture.databasePath)
  try {
    const rawMessages = database.prepare(`
      SELECT workspace_id, channel_id, connection_id, conversation_id, external_message_id,
        sender_id, occurred_at, original_text, received_at, attachment_state
      FROM raw_messages ORDER BY id
    `).all()
    const messages = database.prepare(`
      SELECT id, workspace_id, raw_id, owner_user_id, visibility, processing_state, review_reason, parse_time_zone
      FROM messages ORDER BY id
    `).all()
    const extractions = database.prepare('SELECT raw_id, content_json FROM extractions ORDER BY raw_id').all()
    const candidates = database.prepare(`
      SELECT workspace_id, message_id, item_json, evidence_json, reasons_json FROM item_candidates ORDER BY message_id
    `).all()
    const sourceRows = database.prepare(`
      SELECT legacy_workspace_id, legacy_channel_id, legacy_connection_id, legacy_conversation_id,
        legacy_external_message_id, workspace_id, message_id, imported_at
      FROM m0_import_sources ORDER BY legacy_external_message_id
    `).all()
    return {
      rawMessages,
      messages,
      extractions,
      candidates,
      sourceRows,
      itemCount: rowCount(database, 'items'),
      deliveryCount: rowCount(database, 'bridge_deliveries'),
    }
  } finally {
    database.close()
  }
}

test('M0 导入支持预演、缺映射报告、应用快照和重复导入', async t => {
  const fixture = await createFixture(t, { extraSenders: ['unmapped-sender'] })
  const sourceBytes = await readFile(fixture.sourcePath)
  const beforeApply = Date.now()

  const preview = JSON.parse((await runCli(fixture.dataDirectory, importArgs(fixture))).stdout)
  assert.equal(preview.mode, 'preview')
  assert.equal(preview.insertedCount, 1)
  assert.equal(preview.duplicateCount, 0)
  assert.match(preview.sourceSha256, /^[0-9a-f]{64}$/u)
  assert.equal(typeof preview.traceId, 'string')
  assert.deepEqual(preview.skipped, [{
    sourceRef: `m0:${fixture.extraRawIds[0]}`,
    code: 'MAPPING_MISSING',
  }])
  assert.equal(preview.snapshotPath, undefined)
  assert.equal(preview.sourceSnapshotPath, undefined)

  const emptyState = await readTargetState(fixture)
  assert.equal(emptyState.rawMessages.length, 0)
  assert.equal(emptyState.messages.length, 0)
  assert.equal(emptyState.sourceRows.length, 0)

  const applied = JSON.parse((await runCli(fixture.dataDirectory, importArgs(fixture, true))).stdout)
  const afterApply = Date.now()
  assert.equal(applied.mode, 'apply')
  assert.equal(applied.insertedCount, 1)
  assert.equal(applied.duplicateCount, 0)
  assert.equal(applied.sourceSha256, preview.sourceSha256)
  assert.ok(applied.snapshotPath)
  assert.ok(applied.sourceSnapshotPath)
  const targetSnapshot = await snapshotDatabaseFile(applied.snapshotPath)
  const sourceSnapshot = await snapshotDatabaseFile(applied.sourceSnapshotPath)
  assertDatabaseIntegrity(targetSnapshot)
  assertDatabaseIntegrity(sourceSnapshot)
  assert.equal(hash(await readFile(sourceSnapshot)), applied.sourceSha256)

  const state = await readTargetState(fixture)
  assert.equal(state.rawMessages.length, 1)
  assert.equal(state.messages.length, 1)
  assert.equal(state.extractions.length, 1)
  assert.equal(state.candidates.length, 1)
  assert.equal(state.sourceRows.length, 1)
  assert.equal(state.itemCount, 0)
  assert.equal(state.deliveryCount, 0)
  assert.deepEqual({ ...state.rawMessages[0] }, {
    workspace_id: fixture.workspaceId,
    channel_id: 'wecom',
    connection_id: fixture.connectionId,
    conversation_id: wecomEvent.room,
    external_message_id: wecomEvent.id,
    sender_id: wecomEvent.member,
    occurred_at: Date.parse(wecomEvent.createdAt),
    original_text: wecomEvent.content,
    received_at: state.rawMessages[0].received_at,
    attachment_state: 'none',
  })
  assert.ok(state.rawMessages[0].received_at >= beforeApply)
  assert.ok(state.rawMessages[0].received_at <= afterApply)
  assert.equal(state.messages[0].owner_user_id, fixture.userId)
  assert.equal(state.messages[0].visibility, 'private')
  assert.equal(state.messages[0].processing_state, 'review_required')
  assert.deepEqual(JSON.parse(state.extractions[0].content_json), legacyExtraction)
  assert.equal(state.candidates[0].workspace_id, fixture.workspaceId)
  assert.ok(state.sourceRows[0].imported_at >= beforeApply)
  assert.deepEqual({
    legacy_workspace_id: state.sourceRows[0].legacy_workspace_id,
    legacy_channel_id: state.sourceRows[0].legacy_channel_id,
    legacy_connection_id: state.sourceRows[0].legacy_connection_id,
    legacy_conversation_id: state.sourceRows[0].legacy_conversation_id,
    legacy_external_message_id: state.sourceRows[0].legacy_external_message_id,
  }, {
    legacy_workspace_id: 'demo',
    legacy_channel_id: 'wecom',
    legacy_connection_id: 'wecom-demo',
    legacy_conversation_id: wecomEvent.room,
    legacy_external_message_id: wecomEvent.id,
  })
  assert.deepEqual(await readFile(fixture.sourcePath), sourceBytes)

  const rerun = JSON.parse((await runCli(fixture.dataDirectory, importArgs(fixture, true))).stdout)
  assert.equal(rerun.mode, 'apply')
  assert.equal(rerun.insertedCount, 0)
  assert.equal(rerun.duplicateCount, 1)
  assert.equal(rerun.linkedCount, 0)
  assert.deepEqual(rerun.skipped, [{
    sourceRef: `m0:${fixture.extraRawIds[0]}`,
    code: 'MAPPING_MISSING',
  }])
  assert.equal(rerun.snapshotPath, undefined)
  assert.equal(rerun.sourceSnapshotPath, undefined)
  assert.equal((await readTargetState(fixture)).rawMessages.length, 1)
  assert.deepEqual(await readFile(fixture.sourcePath), sourceBytes)
})

test('工作区清除后 M0 来源对原映射和改绑目标均阻止预演与应用重建', async t => {
  const fixture = await createFixture(t)
  const firstImport = JSON.parse((await runCli(fixture.dataDirectory, importArgs(fixture, true))).stdout)
  assert.equal(firstImport.insertedCount, 1)

  const database = openSQLite(fixture.databasePath)
  let remapped
  try {
    const { access } = purgeWorkspace(database, {
      userId: fixture.userId,
      workspaceId: fixture.workspaceId,
      workspaceName: 'M0 合成导入工作区',
    })
    assert.equal(rowCount(database, 'raw_messages'), 0)
    assert.equal(rowCount(database, 'messages'), 0)

    remapped = access.workspaces.create(fixture.userId, randomUUID(), { name: '清除后改绑目标' }).view
    const remappedConnectionId = 'conn-m0-after-clear'
    database.prepare(`
      INSERT INTO connections (
        id, workspace_id, channel, label, status, capabilities_json,
        created_at, updated_at
      ) VALUES (?, ?, 'wecom', '清除后改绑目标', 'disabled', '{}', ?, ?)
    `).run(remappedConnectionId, remapped.id, Date.now(), Date.now())
    remapped = { ...remapped, connectionId: remappedConnectionId }
  } finally {
    database.close()
  }

  const cleared = {
    sourceRef: `m0:${fixture.firstRawId}`,
    code: 'SOURCE_CLEARED',
  }
  const originalPreview = JSON.parse((await runCli(fixture.dataDirectory, importArgs(fixture))).stdout)
  assert.equal(originalPreview.insertedCount, 0)
  assert.deepEqual(originalPreview.skipped, [cleared])

  const originalApply = JSON.parse((await runCli(fixture.dataDirectory, importArgs(fixture, true))).stdout)
  assert.equal(originalApply.insertedCount, 0)
  assert.deepEqual(originalApply.skipped, [cleared])

  const changedMapping = structuredClone(fixture.mapping)
  changedMapping.mappings[0].workspaceId = remapped.id
  changedMapping.mappings[0].connectionId = remapped.connectionId
  await writeFile(fixture.mappingPath, JSON.stringify(changedMapping), 'utf8')

  const remappedPreview = JSON.parse((await runCli(fixture.dataDirectory, importArgs(fixture))).stdout)
  assert.equal(remappedPreview.insertedCount, 0)
  assert.deepEqual(remappedPreview.skipped, [cleared])

  const remappedApply = JSON.parse((await runCli(fixture.dataDirectory, importArgs(fixture, true))).stdout)
  assert.equal(remappedApply.insertedCount, 0)
  assert.deepEqual(remappedApply.skipped, [cleared])

  const state = await readTargetState(fixture)
  assert.equal(state.rawMessages.length, 0)
  assert.equal(state.messages.length, 0)
  assert.equal(state.sourceRows.length, 0)
  assert.equal(state.extractions.length, 0)
  assert.equal(state.candidates.length, 0)
})

test('已有同来源内容首次导入时只建立来源账本，后续改绑连接按冲突处理', async t => {
  const fixture = await createFixture(t)
  const database = openSQLite(fixture.databasePath)
  try {
    const writeMessageSource = createMessageSourceWriter(database)
    inWriteTransaction(database, () => {
      assert.ok(writeMessageSource({
        workspaceId: fixture.workspaceId,
        userId: fixture.userId,
        channel: 'wecom',
        connectionId: fixture.connectionId,
        conversationId: wecomEvent.room,
        sourceMessageId: wecomEvent.id,
        senderId: wecomEvent.member,
        occurredAt: Date.parse(wecomEvent.createdAt),
        text: wecomEvent.content,
        timeZone: 'Asia/Shanghai',
        timestamp: Date.now(),
      }))
    })
  } finally {
    database.close()
  }

  const preview = JSON.parse((await runCli(fixture.dataDirectory, importArgs(fixture))).stdout)
  assert.equal(preview.insertedCount, 0)
  assert.equal(preview.duplicateCount, 1)
  assert.equal(preview.linkedCount, 1)
  assert.equal((await readTargetState(fixture)).sourceRows.length, 0)

  const applied = JSON.parse((await runCli(fixture.dataDirectory, importArgs(fixture, true))).stdout)
  assert.equal(applied.insertedCount, 0)
  assert.equal(applied.duplicateCount, 1)
  assert.equal(applied.linkedCount, 1)
  assert.ok(applied.snapshotPath)
  assert.ok(applied.sourceSnapshotPath)
  assertDatabaseIntegrity(await snapshotDatabaseFile(applied.snapshotPath))
  assertDatabaseIntegrity(await snapshotDatabaseFile(applied.sourceSnapshotPath))

  let state = await readTargetState(fixture)
  assert.equal(state.rawMessages.length, 1)
  assert.equal(state.messages.length, 1)
  assert.equal(state.rawMessages[0].original_text, wecomEvent.content)
  assert.equal(state.messages[0].owner_user_id, fixture.userId)
  assert.equal(state.messages[0].visibility, 'private')
  assert.equal(state.messages[0].processing_state, 'review_required')
  assert.equal(state.sourceRows.length, 1)

  const secondConnectionId = 'conn-m0-wecom-remapped'
  const target = openSQLite(fixture.databasePath)
  try {
    target.prepare(`
      INSERT INTO connections (
        id, workspace_id, channel, label, status, capabilities_json,
        created_at, updated_at
      ) VALUES (?, ?, 'wecom', '第二个停用合成连接', 'disabled', '{}', ?, ?)
    `).run(secondConnectionId, fixture.workspaceId, Date.now(), Date.now())
  } finally {
    target.close()
  }

  const remapped = structuredClone(fixture.mapping)
  remapped.mappings[0].connectionId = secondConnectionId
  await writeFile(fixture.mappingPath, JSON.stringify(remapped), 'utf8')
  const conflict = JSON.parse((await runCli(fixture.dataDirectory, importArgs(fixture, true))).stdout)
  assert.equal(conflict.insertedCount, 0)
  assert.equal(conflict.duplicateCount, 0)
  assert.equal(conflict.linkedCount, 0)
  assert.deepEqual(conflict.skipped, [{
    sourceRef: `m0:${fixture.firstRawId}`,
    code: 'SOURCE_CONFLICT',
  }])

  state = await readTargetState(fixture)
  assert.equal(state.rawMessages.length, 1)
  assert.equal(state.messages.length, 1)
  assert.equal(state.rawMessages[0].connection_id, fixture.connectionId)
  assert.equal(state.sourceRows.length, 1)
})

test('同一来源键换成不同原文时报告冲突并保留目标首条记录', async t => {
  const fixture = await createFixture(t)
  await runCli(fixture.dataDirectory, importArgs(fixture, true))

  const source = openSQLite(fixture.sourcePath)
  try {
    source.prepare('UPDATE raw_messages SET original_text = ? WHERE id = ?')
      .run(`${wecomEvent.content} 附加的冲突句子。`, fixture.firstRawId)
  } finally {
    source.close()
  }
  const changedSourceBytes = await readFile(fixture.sourcePath)

  const conflict = JSON.parse((await runCli(fixture.dataDirectory, importArgs(fixture, true))).stdout)
  assert.equal(conflict.insertedCount, 0)
  assert.equal(conflict.duplicateCount, 0)
  assert.deepEqual(conflict.skipped, [{
    sourceRef: `m0:${fixture.firstRawId}`,
    code: 'SOURCE_CONFLICT',
  }])
  assert.equal(conflict.snapshotPath, undefined)
  assert.equal(conflict.sourceSnapshotPath, undefined)

  const state = await readTargetState(fixture)
  assert.equal(state.rawMessages.length, 1)
  assert.equal(state.rawMessages[0].original_text, wecomEvent.content)
  assert.deepEqual(await readFile(fixture.sourcePath), changedSourceBytes)
})

test('同一旧来源重新映射到另一有效连接时报告冲突', async t => {
  const fixture = await createFixture(t)
  await runCli(fixture.dataDirectory, importArgs(fixture, true))

  const secondConnectionId = 'conn-m0-wecom-second'
  const database = openSQLite(fixture.databasePath)
  try {
    database.prepare(`
      INSERT INTO connections (
        id, workspace_id, channel, label, status, capabilities_json,
        created_at, updated_at
      ) VALUES (?, ?, 'wecom', '第二个停用合成连接', 'disabled', '{}', ?, ?)
    `).run(secondConnectionId, fixture.workspaceId, Date.now(), Date.now())
  } finally {
    database.close()
  }

  const remapped = structuredClone(fixture.mapping)
  remapped.mappings[0].connectionId = secondConnectionId
  await writeFile(fixture.mappingPath, JSON.stringify(remapped), 'utf8')
  const result = JSON.parse((await runCli(fixture.dataDirectory, importArgs(fixture, true))).stdout)

  assert.equal(result.insertedCount, 0)
  assert.equal(result.duplicateCount, 0)
  assert.deepEqual(result.skipped, [{
    sourceRef: `m0:${fixture.firstRawId}`,
    code: 'SOURCE_CONFLICT',
  }])
  const state = await readTargetState(fixture)
  assert.equal(state.rawMessages.length, 1)
  assert.equal(state.rawMessages[0].connection_id, fixture.connectionId)
  assert.equal(state.sourceRows.length, 1)
})

test('拒绝被破坏的旧整理记录且不写入目标库', async t => {
  const fixture = await createFixture(t)
  const source = openSQLite(fixture.sourcePath)
  try {
    source.prepare('UPDATE extractions SET content_json = ? WHERE raw_id = ?')
      .run(JSON.stringify({ ...legacyExtraction, quote: '原文里不存在的引用。' }), fixture.firstRawId)
  } finally {
    source.close()
  }
  const damagedSourceBytes = await readFile(fixture.sourcePath)

  await assertCliExitCode(fixture.dataDirectory, importArgs(fixture), 4)
  const state = await readTargetState(fixture)
  assert.equal(state.rawMessages.length, 0)
  assert.equal(state.messages.length, 0)
  assert.equal(state.sourceRows.length, 0)
  assert.deepEqual(await readFile(fixture.sourcePath), damagedSourceBytes)
})

test('拒绝错误的目标工作区、所有者、渠道及未停用连接', async t => {
  const cases = [
    ['目标工作区不存在', { mapping: { workspaceId: randomUUID() } }],
    ['所有者不存在或不属于工作区', { mapping: { ownerUserId: randomUUID() } }],
    ['成员已停用', { disabledOwner: true }],
  ]

  for (const [name, options] of cases) {
    await t.test(name, async t => {
      const fixture = await createFixture(t)
      const mapping = structuredClone(fixture.mapping)
      Object.assign(mapping.mappings[0], options.mapping)
      if (options.disabledOwner) {
        const database = openSQLite(fixture.databasePath)
        try {
          database.prepare("UPDATE memberships SET status = 'disabled' WHERE workspace_id = ? AND user_id = ?")
            .run(fixture.workspaceId, fixture.userId)
        } finally {
          database.close()
        }
      }
      await writeFile(fixture.mappingPath, JSON.stringify(mapping), 'utf8')

      await assertCliExitCode(fixture.dataDirectory, importArgs(fixture, true), 2)
      const state = await readTargetState(fixture)
      assert.equal(state.rawMessages.length, 0)
      assert.equal(state.messages.length, 0)
      assert.equal(state.sourceRows.length, 0)
    })
  }

  for (const [name, change] of [
    ['目标连接渠道不符', database => database.prepare("UPDATE connections SET channel = 'wechat' WHERE id = ?")],
    ['目标连接未停用', database => database.prepare("UPDATE connections SET status = 'enabled' WHERE id = ?")],
  ]) {
    await t.test(name, async t => {
      const fixture = await createFixture(t)
      const database = openSQLite(fixture.databasePath)
      try {
        change(database).run(fixture.connectionId)
      } finally {
        database.close()
      }

      await assertCliExitCode(fixture.dataDirectory, importArgs(fixture, true), 2)
      const state = await readTargetState(fixture)
      assert.equal(state.rawMessages.length, 0)
      assert.equal(state.messages.length, 0)
      assert.equal(state.sourceRows.length, 0)
    })
  }
})

test('事务中断会回滚整批写入并保留源库和导入前目标快照', async t => {
  const fixture = await createFixture(t, { extraSenders: ['release-owner'] })
  const sourceBytes = await readFile(fixture.sourcePath)
  const database = openSQLite(fixture.databasePath)
  try {
    database.exec(`
      CREATE TRIGGER fail_second_m0_import
      BEFORE INSERT ON raw_messages
      WHEN NEW.external_message_id = 'message-extra-1'
      BEGIN
        SELECT RAISE(ABORT, 'injected synthetic import failure');
      END;
    `)
  } finally {
    database.close()
  }

  await assertCliExitCode(fixture.dataDirectory, importArgs(fixture, true), 4)
  const state = await readTargetState(fixture)
  assert.equal(state.rawMessages.length, 0)
  assert.equal(state.messages.length, 0)
  assert.equal(state.extractions.length, 0)
  assert.equal(state.candidates.length, 0)
  assert.equal(state.sourceRows.length, 0)
  assert.deepEqual(await readFile(fixture.sourcePath), sourceBytes)

  const backupEntries = await readdir(fixture.backupsDirectory, { withFileTypes: true })
  assert.ok(backupEntries.length > 0, '失败的应用保留升级前目标快照')
  const snapshotFiles = []
  for (const entry of backupEntries) {
    const entryPath = path.join(fixture.backupsDirectory, entry.name)
    if (entry.isFile() && entry.name.endsWith('.sqlite')) snapshotFiles.push(entryPath)
    if (entry.isDirectory()) {
      for (const child of await readdir(entryPath, { withFileTypes: true })) {
        if (child.isFile() && child.name.endsWith('.sqlite')) snapshotFiles.push(path.join(entryPath, child.name))
      }
    }
  }
  assert.ok(snapshotFiles.length > 0, '保全可打开的 SQLite 快照文件')
  for (const snapshotPath of snapshotFiles) assertDatabaseIntegrity(snapshotPath)

  const sourceSnapshot = snapshotFiles.find(snapshotPath => path.basename(snapshotPath) === 'm0-source.sqlite')
  const targetSnapshot = snapshotFiles.find(snapshotPath => path.basename(snapshotPath) === 'workbench.sqlite')
  assert.ok(sourceSnapshot, '失败时保留源库一致性副本')
  assert.ok(targetSnapshot, '失败时保留导入前目标快照')
  const sourceCopy = readDatabase(sourceSnapshot)
  const targetCopy = readDatabase(targetSnapshot)
  try {
    assert.equal(rowCount(sourceCopy, 'raw_messages'), 2)
    assert.equal(rowCount(targetCopy, 'raw_messages'), 0)
  } finally {
    sourceCopy.close()
    targetCopy.close()
  }
})

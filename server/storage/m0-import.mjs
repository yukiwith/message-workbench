import { randomUUID } from 'node:crypto'
import { chmodSync, constants, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createMessageSourceWriter } from '../core/messages.mjs'
import { createClearedSources } from './cleared-sources.mjs'
import { openDataDirectory, StartupError } from '../local/directory.mjs'
import { instanceNeedsSetup } from './initialize.mjs'
import { assertIntegrity, copyDatabaseSnapshot, inspectMigrations, MaintenanceError, sha256File } from './migrate.mjs'
import { convertM0Draft, readM0Rows } from './m0-source.mjs'
import { inWriteTransaction, isStorageEnvironmentError, openSQLite } from './sqlite.mjs'

export class M0ImportInputError extends Error {}

const mappingFields = ['legacyWorkspaceId', 'legacyChannel', 'legacyConnectionId', 'legacySenderId',
  'workspaceId', 'connectionId', 'ownerUserId']
const legacyChannels = new Set(['wecom', 'wechat'])

function fileInfo(path) {
  const actual = realpathSync.native(path)
  const stat = statSync(actual, { bigint: true })
  if (!stat.isFile()) throw new Error('需要普通文件。')
  return { path: actual, dev: stat.dev, ino: stat.ino }
}

function importInputs(sourcePath, mappingPath, target) {
  let source
  let input
  try {
    source = fileInfo(sourcePath)
    input = JSON.parse(readFileSync(fileInfo(mappingPath).path, 'utf8').replace(/^\uFEFF/u, ''))
  } catch (error) {
    throw new M0ImportInputError('请指定可读取的 M0 源文件和有效的 JSON 映射文件。', { cause: error })
  }
  if (source.path === target.path || (source.ino !== 0n && source.ino === target.ino && source.dev === target.dev)) {
    throw new M0ImportInputError('请将 M0 源库与工作台目标库放在不同文件中。')
  }
  if (!input || Object.keys(input).length !== 1 || !Array.isArray(input.mappings)) {
    throw new M0ImportInputError('映射文件须包含 mappings 数组。')
  }

  const mappings = new Map()
  for (const [index, mapping] of input.mappings.entries()) {
    if (!mapping || Object.keys(mapping).length !== mappingFields.length
        || mappingFields.some(field => typeof mapping[field] !== 'string' || !mapping[field].trim())
        || !legacyChannels.has(mapping.legacyChannel)) {
      throw new M0ImportInputError(`第 ${index + 1} 条 M0 映射格式无效。`)
    }
    const { legacyWorkspaceId, legacyChannel, legacyConnectionId, legacySenderId } = mapping
    const key = JSON.stringify([legacyWorkspaceId, legacyChannel, legacyConnectionId, legacySenderId])
    if (mappings.has(key)) throw new M0ImportInputError(`第 ${index + 1} 条 M0 映射的旧提交者重复。`)
    mappings.set(key, { ...mapping, position: index + 1 })
  }
  return { sourcePath: source.path, mappings }
}

function checkTargetMappings(db, mappings) {
  const match = db.prepare(`
    SELECT w.time_zone FROM workspaces w
    JOIN connections c ON c.workspace_id = w.id
    JOIN memberships m ON m.workspace_id = w.id
    JOIN users u ON u.id = m.user_id
    WHERE w.id = ? AND c.id = ? AND c.channel = ? AND c.status = 'disabled'
      AND u.id = ? AND u.status = 'active' AND m.status = 'active'
  `)
  const checked = new Map()
  for (const [key, mapping] of mappings) {
    const { workspaceId, connectionId, legacyChannel, ownerUserId, position } = mapping
    const target = match.get(workspaceId, connectionId, legacyChannel, ownerUserId)
    if (!target) {
      throw new M0ImportInputError(`第 ${position} 条映射需要同一工作区内已停用的同渠道连接和活跃成员。`)
    }
    checked.set(key, { workspaceId, connectionId, ownerUserId, timeZone: target.time_zone })
  }
  return checked
}

function createImportWriter(db, timestamp) {
  const writeMessageSource = createMessageSourceWriter(db)
  const insertProvenance = db.prepare(`
    INSERT INTO m0_import_sources (legacy_workspace_id, legacy_channel_id, legacy_connection_id,
      legacy_conversation_id, legacy_external_message_id, workspace_id, message_id, imported_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertExtraction = db.prepare('INSERT INTO extractions (raw_id, content_json) VALUES (?, ?)')
  const insertCandidate = db.prepare(`
    INSERT INTO item_candidates (id, workspace_id, message_id, item_json, evidence_json, reasons_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `)

  function linkSource(legacyKey, workspaceId, messageId) {
    insertProvenance.run(...legacyKey, workspaceId, messageId, timestamp)
  }

  return {
    linkSource,

    insert(row, target, legacyKey) {
      const { workspaceId, connectionId, ownerUserId, timeZone } = target
      const candidate = convertM0Draft(row, timeZone)
      const stored = writeMessageSource({
        workspaceId, connectionId, userId: ownerUserId, timeZone, timestamp,
        channel: row.channel_id, conversationId: row.conversation_id, sourceMessageId: row.external_message_id,
        senderId: row.sender_id, occurredAt: row.occurredAt, text: row.original_text,
      }, candidate?.reasons.at(-1))
      if (!stored) throw new MaintenanceError('导入期间目标来源键发生变化。')
      const { messageId, rawId } = stored
      linkSource(legacyKey, workspaceId, messageId)
      if (candidate) {
        insertExtraction.run(rawId, row.content_json)
        insertCandidate.run(randomUUID(), workspaceId, messageId,
          candidate.item === null ? null : JSON.stringify(candidate.item),
          JSON.stringify(candidate.evidence), JSON.stringify(candidate.reasons))
      }
    },
  }
}

function compareSource(row, target, existing) {
  return existing.workspace_id === target.workspaceId && existing.connection_id === target.connectionId
    && existing.channel_id === row.channel_id && existing.conversation_id === row.conversation_id
    && existing.external_message_id === row.external_message_id && existing.owner_user_id === target.ownerUserId
    && existing.sender_id === row.sender_id && existing.occurred_at === row.occurredAt
    && existing.original_text === row.original_text
}

function scanImport(db, readRows, mappings, writer, clearedSources, timestamp) {
  const targets = checkTargetMappings(db, mappings)
  const currentSource = `
    SELECT r.workspace_id, r.connection_id, r.channel_id, r.conversation_id, r.external_message_id,
           m.id AS message_id, m.owner_user_id, r.sender_id, r.occurred_at, r.original_text
    FROM raw_messages r LEFT JOIN messages m ON m.workspace_id = r.workspace_id AND m.raw_id = r.id
  `
  const findByLegacy = db.prepare(`
    ${currentSource}
    JOIN m0_import_sources s ON s.workspace_id = m.workspace_id AND s.message_id = m.id
    WHERE s.legacy_workspace_id = ? AND s.legacy_channel_id = ? AND s.legacy_connection_id = ?
      AND s.legacy_conversation_id = ? AND s.legacy_external_message_id = ?
  `)
  const findByTarget = db.prepare(`
    ${currentSource}
    WHERE r.workspace_id = ? AND r.channel_id = ? AND r.connection_id = ?
      AND r.conversation_id = ? AND r.external_message_id = ?
  `)
  const previewed = new Map()
  const result = { insertedCount: 0, duplicateCount: 0, linkedCount: 0, skipped: [] }
  for (const row of readRows()) {
    const { workspace_id, channel_id, connection_id, conversation_id, external_message_id, sender_id, sourceRef } = row
    const target = targets.get(JSON.stringify([workspace_id, channel_id, connection_id, sender_id]))
    if (!target) {
      result.skipped.push({ sourceRef, code: 'MAPPING_MISSING' })
      continue
    }
    const legacyKey = [workspace_id, channel_id, connection_id, conversation_id, external_message_id]
    const targetKey = [target.workspaceId, channel_id, target.connectionId, conversation_id, external_message_id]
    if (clearedSources.has('m0', legacyKey, timestamp)
        || clearedSources.has('message', targetKey, timestamp)) {
      result.skipped.push({ sourceRef, code: 'SOURCE_CLEARED' })
      continue
    }
    const previewKey = JSON.stringify(targetKey)
    const linked = findByLegacy.get(...legacyKey)
    const existing = linked ?? findByTarget.get(...targetKey) ?? previewed.get(previewKey)
    if (existing) {
      if (!compareSource(row, target, existing)) {
        result.skipped.push({ sourceRef, code: 'SOURCE_CONFLICT' })
        continue
      }
      result.duplicateCount++
      if (!linked) {
        writer?.linkSource(legacyKey, target.workspaceId, existing.message_id)
        result.linkedCount++
      }
      continue
    }
    if (writer) writer.insert(row, target, legacyKey)
    else previewed.set(previewKey, {
      workspace_id: target.workspaceId,
      connection_id: target.connectionId,
      owner_user_id: target.ownerUserId,
      channel_id,
      conversation_id,
      external_message_id,
      sender_id,
      occurred_at: row.occurredAt,
      original_text: row.original_text,
    })
    result.insertedCount++
  }
  return result
}

function openReadOnly(path) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 1000; PRAGMA trusted_schema = OFF;')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

async function copyM0Source(sourcePath, copyPath) {
  const source = openReadOnly(sourcePath)
  try {
    await copyDatabaseSnapshot(source, copyPath)
  } finally {
    source.close()
  }
}

async function archiveImport(db, backupsDir, schemaVersion, sourceCopy, sourceSha256) {
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 })
  const archive = mkdtempSync(join(backupsDir, `m0-import-v${schemaVersion}-`))
  const sourceSnapshotPath = join(archive, 'm0-source.sqlite')
  const snapshotPath = join(archive, 'workbench.sqlite')
  copyFileSync(sourceCopy, sourceSnapshotPath, constants.COPYFILE_EXCL)
  chmodSync(sourceSnapshotPath, 0o400)
  writeFileSync(join(archive, 'source.sha256'), `${sourceSha256}  m0-source.sqlite\n`, { flag: 'wx', mode: 0o600 })
  await copyDatabaseSnapshot(db, snapshotPath)
  return { snapshotPath, sourceSnapshotPath }
}

function targetFile(dataDir) {
  try {
    return fileInfo(join(dataDir, 'workbench.sqlite'))
  } catch (error) {
    throw new StartupError('无法打开目标库。请核对数据目录并完成工作台初始化。', 3, { cause: error })
  }
}

export async function importM0(dataDir, { sourcePath, mappingPath, apply = false }, signal) {
  const traceId = randomUUID()
  const target = targetFile(dataDir)
  const input = importInputs(sourcePath, mappingPath, target)
  const directory = apply ? openDataDirectory(dataDir) : null
  let db
  let copyDb
  let temporaryDirectory
  let snapshots
  try {
    db = apply ? openSQLite(target.path) : openReadOnly(target.path)
    const { schemaVersion, migrationStatus } = inspectMigrations(db)
    if (migrationStatus === 'uninitialized') throw new StartupError('目标库尚未初始化。请先运行 npm start。', 3)
    if (migrationStatus === 'pending') throw new MaintenanceError('请先运行 npm start 完成目标库升级。')
    assertIntegrity(db)
    if (instanceNeedsSetup(db)) throw new StartupError('目标库尚未初始化。请先运行 npm start。', 3)

    temporaryDirectory = mkdtempSync(join(resolve(tmpdir()), 'message-workbench-m0-'))
    const copyPath = join(temporaryDirectory, 'source.sqlite')
    await copyM0Source(input.sourcePath, copyPath)
    signal?.throwIfAborted()
    copyDb = openReadOnly(copyPath)
    const readRows = readM0Rows(copyDb)
    const timestamp = Date.now()
    const clearedSources = createClearedSources(db)
    const sourceSha256 = await sha256File(copyPath)
    signal?.throwIfAborted()

    db.exec('BEGIN')
    let preview
    try {
      preview = scanImport(db, readRows, input.mappings, null, clearedSources, timestamp)
    } finally {
      db.exec('ROLLBACK')
    }
    const result = { mode: apply ? 'apply' : 'preview', traceId, sourceSha256, ...preview }
    if (!apply || (preview.insertedCount === 0 && preview.linkedCount === 0)) return result

    snapshots = await archiveImport(db, directory.backupsDir, schemaVersion, copyPath, sourceSha256)
    signal?.throwIfAborted()
    const imported = inWriteTransaction(db, () => {
      const written = scanImport(db, readRows, input.mappings,
        createImportWriter(db, timestamp), clearedSources, timestamp)
      assertIntegrity(db)
      return written
    })
    return { ...result, ...imported, ...snapshots }
  } catch (error) {
    if (error.name === 'AbortError') throw error
    if (snapshots) {
      throw new MaintenanceError(
        `M0 导入失败（${traceId}）。导入前快照位于 ${snapshots.snapshotPath}，源库副本位于 ${snapshots.sourceSnapshotPath}。`,
        { cause: error },
      )
    }
    if (error instanceof M0ImportInputError || error instanceof StartupError || error instanceof MaintenanceError) throw error
    if (isStorageEnvironmentError(error)) {
      throw new StartupError(`无法访问 M0 导入所需的文件或数据库（${traceId}）。`, 3, { cause: error })
    }
    throw new MaintenanceError(`无法检查 M0 数据或创建导入快照（${traceId}）。`, { cause: error })
  } finally {
    try {
      copyDb?.close()
      db?.close()
    } finally {
      directory?.close()
      if (temporaryDirectory) rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  }
}

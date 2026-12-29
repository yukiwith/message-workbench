import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertIntegrity, inspectMigrations, MaintenanceError, sha256File } from './migrate.mjs'
import { openReadOnlySQLite } from './sqlite.mjs'

export const backupDatabaseName = 'snapshot.sqlite'
export const backupManifestName = 'manifest.json'
export const backupFormatVersion = 1

export const { version: appVersion } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
)

export function isBackupId(name) {
  return typeof name === 'string' && /^snapshot-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(name)
}

export function inspectSnapshotDatabase(db) {
  const { schemaVersion } = inspectMigrations(db)
  if (schemaVersion === 0) throw new MaintenanceError('快照中的工作台数据库尚未初始化。')
  const { id: instanceId } = db.prepare('SELECT id FROM workbench_instance WHERE singleton = 1').get() ?? {}
  if (!isInstanceId(instanceId)) throw new MaintenanceError('快照中的工作台实例标识无效。')

  // AUTOINCREMENT retains the high-water mark even after audit retention deletes older rows.
  const auditThrough = schemaVersion >= 2
    ? db.prepare(`
      SELECT MAX(COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'audit_events'), 0),
                 COALESCE((SELECT MAX(id) FROM audit_events), 0)) AS auditThrough
    `).get().auditThrough
    : 0
  if (!Number.isSafeInteger(auditThrough) || auditThrough < 0) {
    throw new MaintenanceError('快照中的审计序号无效。')
  }
  const counts = db.prepare(`
    SELECT (SELECT COUNT(*) FROM workspaces) AS workspaces,
           (SELECT COUNT(*) FROM raw_messages) AS rawMessages,
           ${schemaVersion >= 3 ? '(SELECT COUNT(*) FROM items)' : '0'} AS items,
           (SELECT COUNT(*) FROM memberships) AS memberships
  `).get()
  return { instanceId, auditThrough, schemaVersion, counts: { ...counts } }
}

function isInstanceId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(value)
}

function isIsoTimestamp(value) {
  if (typeof value !== 'string') return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}

function backupFile(path, errorMessage) {
  const details = lstatSync(path, { throwIfNoEntry: false })
  if (!details?.isFile() || details.size === 0) throw new MaintenanceError(errorMessage)
  return details
}

export function readBackupManifest(directory) {
  const path = join(directory, backupManifestName)
  const message = '备份清单缺失或格式无效。'
  if (backupFile(path, message).size > 16_384) throw new MaintenanceError(message)
  let manifest
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new MaintenanceError(message, { cause: error })
  }
  if (!manifest || manifest.formatVersion !== backupFormatVersion
      || !isBackupId(manifest.snapshotId) || !isInstanceId(manifest.instanceId)
      || !isIsoTimestamp(manifest.createdAt)
      || !Number.isSafeInteger(manifest.auditThrough) || manifest.auditThrough < 0
      || !Number.isSafeInteger(manifest.schemaVersion) || manifest.schemaVersion < 1
      || typeof manifest.appVersion !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/u.test(manifest.appVersion)
      || typeof manifest.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(manifest.sha256)
      || manifest.integrity !== 'ok' || manifest.foreignKeys !== 'ok') {
    throw new MaintenanceError(message)
  }
  return manifest
}

export async function verifyBackup(directory) {
  const manifest = readBackupManifest(directory)
  const databasePath = join(directory, backupDatabaseName)
  const { size } = backupFile(databasePath, '备份数据库文件缺失或类型无效。')
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(databasePath + suffix, { throwIfNoEntry: false })) {
      throw new MaintenanceError('备份数据库含 SQLite 日志文件，无法作为独立快照验证。')
    }
  }
  if (await sha256File(databasePath) !== manifest.sha256) {
    throw new MaintenanceError('备份数据库 SHA-256 与清单不一致。')
  }

  const db = openReadOnlySQLite(databasePath, { immutable: true })
  try {
    assertIntegrity(db)
    const { instanceId, auditThrough, schemaVersion, counts } = inspectSnapshotDatabase(db)
    if (manifest.instanceId !== instanceId || manifest.auditThrough !== auditThrough
        || manifest.schemaVersion !== schemaVersion) {
      throw new MaintenanceError('备份数据库的实例、审计序号或结构版本与清单不一致。')
    }
    return { manifest, databasePath, size, counts }
  } finally {
    db.close()
  }
}

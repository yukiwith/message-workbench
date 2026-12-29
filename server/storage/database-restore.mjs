import { chmodSync, constants, copyFileSync, lstatSync, mkdtempSync, readdirSync, renameSync, statfsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { openDataDirectory, openExistingWriterLock, StartupError, writerLockName } from '../local/directory.mjs'
import { inspectSnapshotDatabase, verifyBackup } from './backup-manifest.mjs'
import {
  backupOperationError, isWithin, removeStagingDirectory, resolveDestination, resolveLocalPath,
} from './backup-paths.mjs'
import { assertIntegrity, MaintenanceError, migrateDatabase, schemaMigrations, sha256File } from './migrate.mjs'
import { assertOperationalDatabase, isolateRestoredDatabase, readRestoreIsolation } from './restore-isolation.mjs'
import { isSQLiteBusy, openReadOnlySQLite, openSQLite } from './sqlite.mjs'

const populatedTarget = '恢复目标须为新的或空的本机目录。'
const writerLockFiles = new Set([writerLockName, `${writerLockName}-journal`])

function checkEmptyTarget(path) {
  const details = lstatSync(path, { throwIfNoEntry: false })
  if (!details) return
  if (!details.isDirectory()) throw new StartupError(populatedTarget, 2)

  const entries = readdirSync(path, { withFileTypes: true })
  if (entries.length === 0) return
  // The writer lock can remain after publication fails. A later apply must reacquire it.
  const onlyLock = entries.some(entry => entry.name === writerLockName)
    && entries.every(entry => entry.isFile() && writerLockFiles.has(entry.name))
  if (!onlyLock) throw new StartupError(populatedTarget, 2)
}

function checkRestoreSpace(path, { size, manifest }) {
  const { bavail, bsize } = statfsSync(path, { bigint: true })
  const upgrading = manifest.schemaVersion < schemaMigrations.at(-1).version
  // Allow for the copy, SQLite journal and, for older snapshots, the upgrade archive.
  const required = BigInt(size) * (upgrading ? 4n : 2n) + 1_048_576n
  if (bavail * bsize < required) throw new StartupError('恢复目录所在磁盘的可用空间不足。', 3)
  return Number(required)
}

function inspectCurrentDatabase(path, from, manifest) {
  const file = resolveLocalPath(path)
  if (isWithin(file, from) || !lstatSync(file).isFile()) {
    throw new StartupError('当前库参数须指向备份目录之外的数据库文件。', 2)
  }
  let lock
  try {
    lock = openExistingWriterLock(dirname(file))
  } catch (error) {
    if (!isSQLiteBusy(error)) throw error
    throw new StartupError('当前库仍由工作台占用。请先停止该实例。', 3, { cause: error })
  }
  let db
  try {
    db = openReadOnlySQLite(file)
    db.exec('BEGIN')
    assertOperationalDatabase(db)
    assertIntegrity(db)
    const { instanceId, auditThrough, schemaVersion, counts } = inspectSnapshotDatabase(db)
    if (instanceId !== manifest.instanceId || auditThrough < manifest.auditThrough) {
      throw new MaintenanceError('当前库的实例标识或审计序号与快照不匹配。')
    }
    const { count: auditEventsAfterSnapshot } = schemaVersion >= 2
      ? db.prepare('SELECT COUNT(*) AS count FROM audit_events WHERE id > ?').get(manifest.auditThrough)
      : { count: 0 }
    return { instanceId, schemaVersion, auditThrough, auditEventsAfterSnapshot, counts }
  } finally {
    try {
      db?.close()
    } finally {
      lock?.close()
    }
  }
}

async function prepareRestoredCopy(staging, verified, signal) {
  const { databasePath, manifest, counts } = verified
  const copy = join(staging, 'workbench.sqlite')
  copyFileSync(databasePath, copy, constants.COPYFILE_EXCL)
  chmodSync(copy, 0o600)
  if (await sha256File(copy) !== manifest.sha256) {
    throw new MaintenanceError('恢复暂存文件的 SHA-256 与备份清单不一致。')
  }
  signal?.throwIfAborted()

  const db = openSQLite(copy)
  try {
    db.exec('PRAGMA trusted_schema = OFF')
    assertOperationalDatabase(db)
    const schemaVersion = await migrateDatabase(db, { backupsDir: join(staging, 'backups') })
    signal?.throwIfAborted()
    const changes = isolateRestoredDatabase(db, manifest)
    const restored = inspectSnapshotDatabase(db)
    if (Object.entries(counts).some(([name, count]) => restored.counts[name] !== count)) {
      throw new MaintenanceError('恢复库的原文、事项或工作区计数与快照不一致。')
    }
    if (db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
      throw new MaintenanceError('无法完成恢复库的 SQLite 日志合并。')
    }
    return { copy, schemaVersion, restoreIsolation: readRestoreIsolation(db), changes }
  } finally {
    db.close()
  }
}

function publishRestoredCopy(into, copy) {
  checkEmptyTarget(into)
  const target = openDataDirectory(into)
  try {
    checkEmptyTarget(target.directory)
    renameSync(copy, target.databasePath)
  } finally {
    target.close()
  }
}

export async function restoreDatabase(dataDir, { fromPath, intoPath, currentPath, apply = false }, signal) {
  let staging
  let parent
  try {
    const from = resolveLocalPath(fromPath)
    const into = resolveDestination(intoPath)
    const active = resolveLocalPath(dataDir, { allowMissing: true })
    if ([active, from].some(path => isWithin(into, path) || isWithin(path, into))) {
      throw new StartupError('恢复目标须独立于当前数据目录和备份目录。', 2)
    }
    if (!lstatSync(from).isDirectory()) throw new StartupError('备份来源须为目录。', 2)
    checkEmptyTarget(into)
    const verified = await verifyBackup(from)
    const { manifest, counts } = verified
    parent = dirname(into)
    const requiredFreeBytes = checkRestoreSpace(parent, verified)
    const current = currentPath ? inspectCurrentDatabase(currentPath, from, manifest) : null
    signal?.throwIfAborted()
    const result = {
      mode: apply ? 'apply' : 'preview',
      directory: into,
      databasePath: join(into, 'workbench.sqlite'),
      manifest,
      counts,
      targetSchemaVersion: schemaMigrations.at(-1).version,
      requiredFreeBytes,
      reviewRequired: true,
      current,
    }
    if (!apply) return result

    staging = mkdtempSync(join(parent, '.workbench-restore-'))
    const { copy, ...applied } = await prepareRestoredCopy(staging, verified, signal)
    signal?.throwIfAborted()
    publishRestoredCopy(into, copy)
    return { ...result, ...applied }
  } catch (error) {
    throw backupOperationError(error, '本机数据库恢复')
  } finally {
    if (staging) removeStagingDirectory(staging, parent)
  }
}

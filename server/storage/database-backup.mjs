import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { StartupError } from '../local/directory.mjs'
import {
  appVersion, backupDatabaseName, backupFormatVersion, backupManifestName, inspectSnapshotDatabase,
} from './backup-manifest.mjs'
import {
  backupOperationError, isWithin, removeStagingDirectory, resolveDestination, resolveLocalPath,
} from './backup-paths.mjs'
import { assertIntegrity, copyDatabaseSnapshot, MaintenanceError, sha256File } from './migrate.mjs'
import { assertOperationalDatabase } from './restore-isolation.mjs'
import { openReadOnlySQLite, openSQLite } from './sqlite.mjs'

function backupDestination(source, snapshotId, customPath) {
  if (customPath) {
    const path = resolveDestination(customPath)
    if (isWithin(path, source)) throw new StartupError('自选备份目录须在工作数据目录之外。', 2)
    return path
  }
  const managed = join(source, 'backups')
  mkdirSync(managed, { recursive: true, mode: 0o700 })
  if (!lstatSync(managed).isDirectory()) throw new StartupError('本机受管备份路径须为实际目录。', 3)
  return join(resolveLocalPath(managed), snapshotId)
}

function publishBackup(staged, destination) {
  try {
    mkdirSync(destination, { mode: 0o700 })
  } catch (error) {
    if (error.code === 'EEXIST') throw new StartupError('备份目标目录必须为新目录。', 2)
    throw error
  }
  const databasePath = join(destination, backupDatabaseName)
  let databasePublished = false
  try {
    renameSync(join(staged, backupDatabaseName), databasePath)
    databasePublished = true
    renameSync(join(staged, backupManifestName), join(destination, backupManifestName))
  } catch (error) {
    if (databasePublished) unlinkSync(databasePath)
    rmdirSync(destination)
    throw error
  }
  return databasePath
}

export async function backupDatabase(dataDir, { outPath, name } = {}, signal) {
  const snapshotId = `snapshot-${randomUUID()}`
  let sourceDb
  let staging
  let parent
  try {
    const source = resolveLocalPath(dataDir)
    const sourceFile = join(source, 'workbench.sqlite')
    if (!lstatSync(sourceFile, { throwIfNoEntry: false })?.isFile()) {
      throw new StartupError('工作数据库不存在或不是文件。请核对数据目录。', 3)
    }
    const destination = backupDestination(source, snapshotId, outPath)
    if (lstatSync(destination, { throwIfNoEntry: false })) throw new StartupError('备份目标目录必须为新目录。', 2)
    parent = dirname(destination)
    staging = mkdtempSync(join(parent, '.workbench-backup-'))
    const stagedDatabase = join(staging, backupDatabaseName)

    sourceDb = openReadOnlySQLite(sourceFile)
    await copyDatabaseSnapshot(sourceDb, stagedDatabase)
    sourceDb.close()
    sourceDb = undefined
    signal?.throwIfAborted()

    const snapshot = openSQLite(stagedDatabase)
    let metadata
    try {
      assertOperationalDatabase(snapshot)
      if (snapshot.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
        throw new MaintenanceError('无法将备份数据库保存为独立文件。')
      }
      assertIntegrity(snapshot)
      const { instanceId, auditThrough, schemaVersion } = inspectSnapshotDatabase(snapshot)
      metadata = { instanceId, auditThrough, schemaVersion }
    } finally {
      snapshot.close()
    }
    const manifest = {
      formatVersion: backupFormatVersion,
      snapshotId,
      ...metadata,
      createdAt: new Date().toISOString(),
      appVersion,
      ...(name ? { name } : {}),
      sha256: await sha256File(stagedDatabase),
      integrity: 'ok',
      foreignKeys: 'ok',
    }
    signal?.throwIfAborted()
    writeFileSync(join(staging, backupManifestName), `${JSON.stringify(manifest, null, 2)}\n`,
      { flag: 'wx', mode: 0o600, flush: true })
    const databasePath = publishBackup(staging, destination)
    return { ...manifest, directory: destination, databasePath }
  } catch (error) {
    throw backupOperationError(error, '本机数据库备份')
  } finally {
    try {
      sourceDb?.close()
    } finally {
      if (staging) removeStagingDirectory(staging, parent)
    }
  }
}

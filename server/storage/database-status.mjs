import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  assertIntegrity, inspectMigrations, MaintenanceError, schemaMigrations, sha256File,
} from './migrate.mjs'
import {
  appVersion, backupDatabaseName, backupManifestName, isBackupId, readBackupManifest, verifyBackup,
} from './backup-manifest.mjs'
import { readRestoreIsolation } from './restore-isolation.mjs'
import { isSQLiteBusy, isStorageEnvironmentError } from './sqlite.mjs'
import { openExistingWriterLock, StartupError } from '../local/directory.mjs'

const legacyBackupDirectoryName = /^(?:schema|m0-import)-v\d+-/u

async function readLockStatus(dataDir) {
  let lockFile
  try {
    lockFile = openExistingWriterLock(dataDir)
    return 'available'
  } catch (error) {
    if (isSQLiteBusy(error)) return 'held'
    if (error instanceof StartupError) throw error
    throw new StartupError('无法检查本机工作台锁状态。', 3, { cause: error })
  } finally {
    lockFile?.close()
  }
}

async function listBackupCandidates(backupsDir) {
  let entries
  try {
    const directoryDetails = await lstat(backupsDir)
    if (directoryDetails.isSymbolicLink()) return []
    if (!directoryDetails.isDirectory()) {
      throw new StartupError('本机数据库备份路径不是目录。', 3)
    }
    entries = await readdir(backupsDir, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw new StartupError('无法检查本机数据库备份目录。', 3, { cause: error })
  }

  const candidates = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const directory = join(backupsDir, entry.name)
    let directoryDetails
    try {
      directoryDetails = await lstat(directory)
      if (!directoryDetails.isDirectory()) continue
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
      throw new StartupError('无法检查本机数据库备份目录。', 3, { cause: error })
    }

    if (isBackupId(entry.name)) {
      let sortTime = directoryDetails.mtimeMs
      let manifestExists = false
      try {
        const manifestPath = join(directory, backupManifestName)
        const manifestDetails = await lstat(manifestPath)
        manifestExists = true
        if (manifestDetails.isFile()) {
          const manifest = readBackupManifest(directory)
          const manifestTime = Date.parse(manifest.createdAt)
          if (Number.isFinite(manifestTime)) sortTime = manifestTime
        }
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
          manifestExists = false
        } else if (error instanceof MaintenanceError) {
          manifestExists = true
        } else {
          throw new StartupError('无法读取本机数据库备份清单。', 3, { cause: error })
        }
      }
      if (!manifestExists) {
        try {
          const databaseDetails = await lstat(join(directory, backupDatabaseName))
          if (!databaseDetails.isFile()) continue
        } catch (error) {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
          throw new StartupError('无法检查本机数据库快照文件。', 3, { cause: error })
        }
      }
      candidates.push({
        kind: 'managed', id: entry.name, directory,
        path: join(directory, backupDatabaseName), sortTime,
      })
      continue
    }

    if (!legacyBackupDirectoryName.test(entry.name)) continue
    const path = join(directory, 'workbench.sqlite')
    try {
      const details = await lstat(path)
      if (details.isFile()) {
        candidates.push({ kind: 'legacy', id: entry.name, directory, path, sortTime: details.mtimeMs })
      }
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
      throw new StartupError('无法检查本机数据库快照文件。', 3, { cause: error })
    }
  }

  return candidates.sort((left, right) => right.sortTime - left.sortTime
    || right.id.localeCompare(left.id))
}

async function latestManagedBackup(candidate) {
  const failed = {
    id: candidate.id,
    snapshotId: candidate.id,
    path: candidate.path,
    createdAt: new Date(candidate.sortTime).toISOString(),
    appVersion,
    schemaVersion: null,
    sha256: null,
    integrity: 'failed',
  }
  try {
    const verified = await verifyBackup(candidate.directory)
    const manifest = verified.manifest
    if (manifest.snapshotId !== candidate.id) return failed
    return {
      ...manifest,
      id: manifest.snapshotId,
      path: verified.databasePath,
      size: verified.size,
      counts: verified.counts,
      integrity: manifest.integrity,
    }
  } catch {
    return failed
  }
}

async function latestLegacyBackup(candidate) {
  let sha256 = null
  try {
    sha256 = await sha256File(candidate.path)
  } catch (error) {
    throw new StartupError('无法读取本机数据库快照文件。', 3, { cause: error })
  }

  let schemaVersion = null
  let integrity = 'failed'
  let database
  try {
    database = new DatabaseSync(candidate.path, { readOnly: true })
    assertIntegrity(database)
    integrity = 'ok'
    try {
      schemaVersion = inspectMigrations(database).schemaVersion
    } catch {
      // Physical integrity and migration compatibility are reported separately.
    }
  } catch (error) {
    if (isStorageEnvironmentError(error)) {
      throw new StartupError('无法校验本机数据库快照文件。', 3, { cause: error })
    }
    // Keep a safe status record for a completed file that fails verification.
  } finally {
    database?.close()
  }

  return {
    id: candidate.id,
    path: candidate.path,
    createdAt: new Date(candidate.sortTime).toISOString(),
    schemaVersion,
    sha256,
    integrity,
  }
}

async function latestBackup(dataDir) {
  const candidates = await listBackupCandidates(join(dataDir, 'backups'))
  const candidate = candidates[0]
  if (!candidate) return null
  if (candidate.kind === 'managed') return latestManagedBackup(candidate)
  return latestLegacyBackup(candidate)
}

async function inspectMainDatabase(databasePath) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    assertIntegrity(database)
    return {
      ...inspectMigrations(database),
      restoreIsolation: readRestoreIsolation(database),
    }
  } finally {
    database.close()
  }
}

async function hasMainDatabase(databasePath) {
  try {
    const details = await lstat(databasePath)
    if (!details.isFile()) throw new StartupError('本机工作台数据库路径不是文件。', 3)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    if (error instanceof StartupError) throw error
    throw new StartupError('无法检查本机工作台数据库文件。', 3, { cause: error })
  }
}

export async function readDatabaseStatus(dataDir) {
  const databasePath = join(dataDir, 'workbench.sqlite')
  const supportedSchemaVersion = schemaMigrations.at(-1).version
  const [lockStatus, backup, databaseExists] = await Promise.all([
    readLockStatus(dataDir),
    latestBackup(dataDir),
    hasMainDatabase(databasePath),
  ])

  if (!databaseExists) {
    return {
      appVersion,
      databasePath,
      schemaVersion: 0,
      supportedSchemaVersion,
      migrationStatus: 'uninitialized',
      pendingVersions: schemaMigrations.map(({ version }) => version),
      lockStatus,
      latestBackup: backup,
      restoreIsolation: null,
    }
  }

  try {
    const migration = await inspectMainDatabase(databasePath)
    return {
      appVersion,
      databasePath,
      ...migration,
      lockStatus,
      latestBackup: backup,
    }
  } catch (error) {
    if (isStorageEnvironmentError(error)) {
      throw new StartupError('无法读取或校验本机工作台数据库。', 3, { cause: error })
    }
    return {
      appVersion,
      databasePath,
      schemaVersion: null,
      supportedSchemaVersion,
      migrationStatus: 'incompatible',
      pendingVersions: [],
      error: error instanceof MaintenanceError
        ? error.message
        : '无法检查数据库版本或完整性。',
      lockStatus,
      latestBackup: backup,
      restoreIsolation: null,
    }
  }
}

import { readFileSync } from 'node:fs'
import { lstat, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import {
  assertIntegrity, inspectMigrations, MaintenanceError, schemaMigrations, sha256File,
} from './migrate.mjs'
import { isSQLiteBusy, isStorageEnvironmentError } from './sqlite.mjs'
import { StartupError } from '../local/directory.mjs'

const { version: appVersion } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
)

async function readLockStatus(dataDir) {
  const lockPath = join(dataDir, '.writer-lock.sqlite')
  try {
    const details = await lstat(lockPath)
    if (!details.isFile()) throw new StartupError('本机工作台锁路径不是文件。', 3)
  } catch (error) {
    if (error.code === 'ENOENT') return 'available'
    if (error instanceof StartupError) throw error
    throw new StartupError('无法检查本机工作台锁文件。', 3, { cause: error })
  }

  let lockFile
  try {
    const lockUri = `${pathToFileURL(lockPath).href}?mode=rw`
    lockFile = new DatabaseSync(lockUri)
    lockFile.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK;')
    return 'available'
  } catch (error) {
    if (isSQLiteBusy(error)) return 'held'
    throw new StartupError('无法检查本机工作台锁状态。', 3, { cause: error })
  } finally {
    lockFile?.close()
  }
}

async function latestBackup(dataDir) {
  const backupsDir = join(dataDir, 'backups')
  let entries
  try {
    entries = await readdir(backupsDir, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new StartupError('无法检查本机数据库备份目录。', 3, { cause: error })
  }

  const candidates = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^(?:schema|m0-import)-v\d+-/u.test(entry.name)) continue
    const path = join(backupsDir, entry.name, 'workbench.sqlite')
    try {
      const details = await stat(path)
      if (details.isFile()) candidates.push({ id: entry.name, path, details })
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
      throw new StartupError('无法检查本机数据库快照文件。', 3, { cause: error })
    }
  }
  candidates.sort((left, right) => right.details.mtimeMs - left.details.mtimeMs
    || right.id.localeCompare(left.id))
  const candidate = candidates[0]
  if (!candidate) return null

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
    createdAt: candidate.details.mtime.toISOString(),
    schemaVersion,
    sha256,
    integrity,
  }
}

async function inspectMainDatabase(databasePath) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    assertIntegrity(database)
    return inspectMigrations(database)
  } finally {
    database.close()
  }
}

async function hasMainDatabase(databasePath) {
  try {
    const details = await stat(databasePath)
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
    }
  }
}

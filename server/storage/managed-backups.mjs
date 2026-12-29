import { join } from 'node:path'
import { lstatSync, readdirSync, rmdirSync, rmSync } from 'node:fs'
import {
  backupDatabaseName, backupManifestName, isBackupId, readBackupManifest,
} from './backup-manifest.mjs'
import { MaintenanceError } from './migrate.mjs'

const dayMs = 24 * 60 * 60 * 1000
const legacyDirectoryName = /^(?:schema|m0-import)-v\d+-[A-Za-z0-9]{6}$/u
const retryableRemovalErrors = new Set(['EACCES', 'EBUSY', 'EPERM', 'EROFS'])

const sqliteSidecarNames = databaseName => [
  `${databaseName}-wal`,
  `${databaseName}-shm`,
  `${databaseName}-journal`,
]

const legacySchemaFiles = new Set([
  'workbench.sqlite',
  'workbench.sqlite.partial',
  ...sqliteSidecarNames('workbench.sqlite'),
])

const legacyImportFiles = new Set([
  ...legacySchemaFiles,
  'm0-source.sqlite',
  'm0-source.sqlite.partial',
  'source.sha256',
  ...sqliteSidecarNames('m0-source.sqlite'),
])

function readDirectoryEntries(directory) {
  try {
    const details = lstatSync(directory)
    if (!details.isDirectory()) return null
    return readdirSync(directory, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

function readKnownFiles(directory, allowedNames) {
  const entries = readDirectoryEntries(directory)
  if (!entries) return null

  const filePaths = []
  for (const entry of entries) {
    if (!allowedNames.has(entry.name) || !entry.isFile()) return null
    const path = join(directory, entry.name)
    try {
      if (!lstatSync(path).isFile()) return null
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
      throw error
    }
    filePaths.push(path)
  }
  return filePaths
}

function removeEmptyDirectory(directory) {
  try {
    rmdirSync(directory)
    return true
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ENOTEMPTY') return false
    throw error
  }
}

function validManifestCreatedAt(directory, snapshotId) {
  const manifestPath = join(directory, backupManifestName)
  try {
    if (!lstatSync(manifestPath).isFile()) return null
    const manifest = readBackupManifest(directory)
    if (manifest.snapshotId !== snapshotId || typeof manifest.createdAt !== 'string') return null
    const importedAt = typeof manifest.importedAt === 'string' ? Date.parse(manifest.importedAt) : NaN
    const createdAt = Number.isFinite(importedAt) ? importedAt : Date.parse(manifest.createdAt)
    return Number.isFinite(createdAt) ? createdAt : null
  } catch (error) {
    if (error instanceof MaintenanceError || error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

function removeManagedSnapshot(directory, snapshotId, now) {
  const allowedNames = new Set([backupDatabaseName, backupManifestName])
  const filePaths = readKnownFiles(directory, allowedNames)
  const manifestPath = join(directory, backupManifestName)
  if (!filePaths || !filePaths.includes(manifestPath) || filePaths.length > allowedNames.size) return false

  const createdAt = validManifestCreatedAt(directory, snapshotId)
  if (createdAt === null || now - createdAt < 14 * dayMs) return false

  const databasePath = join(directory, backupDatabaseName)
  if (filePaths.includes(databasePath)) rmSync(databasePath, { recursive: false, force: true })
  rmSync(manifestPath, { recursive: false, force: true })
  return removeEmptyDirectory(directory)
}

function removeLegacySnapshot(directory, files, now) {
  const databasePath = join(directory, 'workbench.sqlite')
  if (files.length === 0) return removeEmptyDirectory(directory)
  if (!files.includes(databasePath)) return false

  let modifiedAt
  try {
    const details = lstatSync(databasePath)
    if (!details.isFile()) return false
    modifiedAt = details.mtimeMs
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
  if (now - modifiedAt < 14 * dayMs) return false

  files.sort((left, right) => Number(left === databasePath) - Number(right === databasePath))
  for (const path of files) rmSync(path, { recursive: false, force: true })
  return removeEmptyDirectory(directory)
}

export function sweepManagedBackups(backupsDir, now = Date.now()) {
  const entries = readDirectoryEntries(backupsDir)
  if (!entries) return 0

  let removed = 0
  let retryableError
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const directory = join(backupsDir, entry.name)
    try {
      let didRemove = false
      if (isBackupId(entry.name)) {
        didRemove = removeManagedSnapshot(directory, entry.name, now)
      } else if (legacyDirectoryName.test(entry.name)) {
        const allowedNames = entry.name.startsWith('m0-import-') ? legacyImportFiles : legacySchemaFiles
        const files = readKnownFiles(directory, allowedNames)
        if (files) didRemove = removeLegacySnapshot(directory, files, now)
      }
      if (didRemove) removed++
    } catch (error) {
      if (!retryableRemovalErrors.has(error.code)) throw error
      retryableError ??= error
    }
  }
  if (retryableError) throw retryableError
  return removed
}

import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

export function openSQLite(path) {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 1000; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function openReadOnlySQLite(path, { immutable = false } = {}) {
  const location = immutable ? `${pathToFileURL(path).href}?mode=ro&immutable=1` : path
  const db = new DatabaseSync(location, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 1000; PRAGMA trusted_schema = OFF;')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function inWriteTransaction(db, write) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = write()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

export function isSQLiteBusy(error) {
  const primaryCode = error.errcode & 0xff
  return error.code === 'ERR_SQLITE_ERROR' && (primaryCode === 5 || primaryCode === 6)
}

const storageFileErrors = new Set([
  'EACCES', 'EBUSY', 'EEXIST', 'EIO', 'EISDIR', 'EMFILE', 'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'EPERM', 'EROFS',
])

export function isStorageEnvironmentError(error) {
  if (storageFileErrors.has(error.code)) return true
  if (error.errcode === undefined) return false
  // SQLite READONLY, IOERR, FULL and CANTOPEN.
  return isSQLiteBusy(error) || [8, 10, 13, 14].includes(error.errcode & 0xff)
}

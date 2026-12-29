import { createReadStream, createWriteStream, lstatSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, statfs, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ApiError } from '../access/problem.mjs'
import {
  appVersion, backupDatabaseName, backupFormatVersion, backupManifestName, isBackupId, verifyBackup,
} from '../storage/backup-manifest.mjs'
import { isStorageEnvironmentError } from '../storage/sqlite.mjs'
import { removeStagingDirectory, resolveDestination, resolveLocalPath } from '../storage/backup-paths.mjs'

export const backupPackageMediaType = 'application/vnd.message-workbench.backup'

const packageMagic = Buffer.from('MWBACK01', 'ascii')
const headerLengthBytes = 4
const maxHeaderBytes = 16_384
const knownManifestFields = new Set([
  'formatVersion', 'snapshotId', 'instanceId', 'auditThrough', 'schemaVersion',
  'createdAt', 'appVersion', 'sha256', 'integrity', 'foreignKeys', 'name', 'importedAt',
])
const requiredManifestFields = [
  'formatVersion', 'snapshotId', 'instanceId', 'auditThrough', 'schemaVersion',
  'createdAt', 'appVersion', 'sha256', 'integrity', 'foreignKeys',
]

function invalidPackage() {
  return new ApiError(400, 'INVALID_BACKUP_PACKAGE', '备份文件格式无效或快照校验未通过。')
}

function packageConflict() {
  return new ApiError(409, 'BACKUP_PACKAGE_CONFLICT', '相同备份 ID 已存在，但内容或实例标识不同。')
}

function storageUnavailable() {
  return new ApiError(503, 'BACKUP_STORAGE_UNAVAILABLE', '本机备份目录或磁盘当前不可用。')
}

function importFailed() {
  return new ApiError(500, 'BACKUP_IMPORT_FAILED', '无法完成本机备份导入。')
}

function isIsoTimestamp(value) {
  if (typeof value !== 'string') return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}

function validName(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
    && value.isWellFormed() && !value.includes('\0') && [...value].length <= 80
}

function validateManifest(manifest, { allowMissingName = false } = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw invalidPackage()
  const fields = Object.keys(manifest)
  if (fields.some(field => !knownManifestFields.has(field))
      || requiredManifestFields.some(field => !Object.hasOwn(manifest, field))) throw invalidPackage()

  if (manifest.formatVersion !== backupFormatVersion || !isBackupId(manifest.snapshotId)
      || typeof manifest.instanceId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(manifest.instanceId)
      || !isIsoTimestamp(manifest.createdAt)
      || !Number.isSafeInteger(manifest.auditThrough) || manifest.auditThrough < 0
      || !Number.isSafeInteger(manifest.schemaVersion) || manifest.schemaVersion < 1
      || typeof manifest.appVersion !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/u.test(manifest.appVersion)
      || typeof manifest.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(manifest.sha256)
      || manifest.integrity !== 'ok' || manifest.foreignKeys !== 'ok'
      || (Object.hasOwn(manifest, 'name') && !validName(manifest.name))
      || (!allowMissingName && !Object.hasOwn(manifest, 'name'))
      || (Object.hasOwn(manifest, 'importedAt') && !isIsoTimestamp(manifest.importedAt))) {
    throw invalidPackage()
  }
  return manifest
}

function makeByteReader(source) {
  if (!source || typeof source[Symbol.asyncIterator] !== 'function') throw invalidPackage()
  const iterator = source[Symbol.asyncIterator]()
  let current = Buffer.alloc(0)
  let offset = 0
  let ended = false

  async function advance() {
    while (offset >= current.length && !ended) {
      const item = await iterator.next()
      if (item.done) {
        ended = true
        current = Buffer.alloc(0)
        offset = 0
        return
      }
      if (Buffer.isBuffer(item.value)) current = item.value
      else if (item.value instanceof Uint8Array) {
        current = Buffer.from(item.value.buffer, item.value.byteOffset, item.value.byteLength)
      } else {
        throw invalidPackage()
      }
      offset = 0
    }
  }

  return {
    async readExact(length) {
      const parts = []
      let remaining = length
      while (remaining > 0) {
        await advance()
        if (offset >= current.length) throw invalidPackage()
        const take = Math.min(remaining, current.length - offset)
        parts.push(current.subarray(offset, offset + take))
        offset += take
        remaining -= take
      }
      return Buffer.concat(parts, length)
    },
    async *readExactlyTo(length) {
      let remaining = length
      while (remaining > 0) {
        await advance()
        if (offset >= current.length) throw invalidPackage()
        const take = Math.min(remaining, current.length - offset)
        yield current.subarray(offset, offset + take)
        offset += take
        remaining -= take
      }
      await advance()
      if (offset < current.length) throw invalidPackage()
    },
  }
}

function packageHeader(manifest, bytes) {
  const json = Buffer.from(JSON.stringify({ manifest, bytes }), 'utf8')
  if (json.length === 0 || json.length > maxHeaderBytes) throw invalidPackage()
  const prefix = Buffer.alloc(packageMagic.length + headerLengthBytes)
  packageMagic.copy(prefix)
  prefix.writeUInt32BE(json.length, packageMagic.length)
  return { json, prefix, length: prefix.length + json.length + bytes }
}

export function downloadBackupPackage(verified) {
  try {
    const sourceManifest = validateManifest(verified?.manifest, { allowMissingName: true })
    const size = verified?.size
    const databasePath = verified?.databasePath
    if (!Number.isSafeInteger(size) || size < 1 || typeof databasePath !== 'string') throw invalidPackage()
    const databaseDetails = lstatSync(databasePath, { throwIfNoEntry: false })
    if (!databaseDetails?.isFile() || databaseDetails.size !== size) throw invalidPackage()

    const namedManifest = {
      ...sourceManifest,
      name: sourceManifest.name ?? sourceManifest.snapshotId,
    }
    validateManifest(namedManifest)
    const header = packageHeader(namedManifest, size)
    const stream = Readable.from((async function* streamPackage() {
      yield header.prefix
      yield header.json
      const source = createReadStream(databasePath)
      try {
        for await (const chunk of source) yield chunk
      } finally {
        source.destroy()
      }
    })())
    return { stream, length: header.length }
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (isStorageEnvironmentError(error)) throw storageUnavailable()
    throw importFailed()
  }
}

async function ensureManagedBackupsDirectory(backupsDir) {
  if (typeof backupsDir !== 'string' || !backupsDir) throw importFailed()
  const destination = resolveDestination(backupsDir)
  await mkdir(destination, { recursive: true, mode: 0o700 })
  const details = await lstat(destination)
  if (!details.isDirectory()) throw storageUnavailable()
  return resolveLocalPath(destination)
}

async function inspectExisting(directory, incomingManifest) {
  try {
    const details = await lstat(directory)
    if (!details.isDirectory()) throw packageConflict()
    const actual = await realpath(directory)
    if (actual !== directory) throw packageConflict()
    const entries = await readdir(directory, { withFileTypes: true })
    if (entries.length !== 2 || !entries.every(entry => entry.isFile()
        && [backupDatabaseName, backupManifestName].includes(entry.name))) throw packageConflict()

    const verified = await verifyBackup(directory)
    if (verified.manifest.snapshotId !== incomingManifest.snapshotId
        || verified.manifest.sha256 !== incomingManifest.sha256
        || verified.manifest.instanceId !== incomingManifest.instanceId) throw packageConflict()
    return verified
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (isStorageEnvironmentError(error)) throw storageUnavailable()
    throw packageConflict()
  }
}

async function existingAt(directory, incomingManifest) {
  try {
    await lstat(directory)
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    if (isStorageEnvironmentError(error)) throw storageUnavailable()
    throw importFailed()
  }
  return inspectExisting(directory, incomingManifest)
}

function trustedImportedAt(now) {
  if (typeof now !== 'function') throw importFailed()
  const value = now()
  const timestamp = value instanceof Date ? value.getTime() : value
  if (!Number.isSafeInteger(timestamp)) throw importFailed()
  const result = new Date(timestamp)
  if (Number.isNaN(result.getTime())) throw importFailed()
  return result.toISOString()
}

export async function importBackupPackage(stream, { backupsDir, contentLength, now = Date.now } = {}) {
  let staging
  let stagingParent
  try {
    if (!Number.isSafeInteger(contentLength) || contentLength < packageMagic.length + headerLengthBytes + 2) {
      throw invalidPackage()
    }
    const reader = makeByteReader(stream)
    const prefix = await reader.readExact(packageMagic.length + headerLengthBytes)
    if (!prefix.subarray(0, packageMagic.length).equals(packageMagic)) throw invalidPackage()
    const jsonLength = prefix.readUInt32BE(packageMagic.length)
    if (jsonLength < 2 || jsonLength > maxHeaderBytes) throw invalidPackage()

    const headerBytes = await reader.readExact(jsonLength)
    let header
    try {
      const json = new TextDecoder('utf-8', { fatal: true }).decode(headerBytes)
      header = JSON.parse(json)
    } catch {
      throw invalidPackage()
    }
    if (!header || typeof header !== 'object' || Array.isArray(header)
        || Object.keys(header).length !== 2 || !Object.hasOwn(header, 'manifest') || !Object.hasOwn(header, 'bytes')) {
      throw invalidPackage()
    }
    const manifest = validateManifest(header.manifest, { allowMissingName: true })
    if (!Object.hasOwn(manifest, 'name')) manifest.name = manifest.snapshotId
    const bytes = header.bytes
    const declaredLength = packageMagic.length + headerLengthBytes + jsonLength + bytes
    if (!Number.isSafeInteger(bytes) || bytes < 1 || !Number.isSafeInteger(declaredLength)
        || declaredLength !== contentLength) throw invalidPackage()

    const backupsPath = await ensureManagedBackupsDirectory(backupsDir)
    const space = await statfs(backupsPath, { bigint: true })
    if (space.bsize * space.bavail < BigInt(bytes + maxHeaderBytes)) {
      throw new ApiError(503, 'DISK_FULL', '本机磁盘空间不足，无法导入此副本。', { retryable: true })
    }
    stagingParent = backupsPath
    staging = await mkdtemp(join(backupsPath, '.workbench-import-'))
    const actualStaging = resolveLocalPath(staging)
    if (actualStaging !== staging || dirname(actualStaging) !== backupsPath
        || !basename(actualStaging).startsWith('.workbench-import-')) throw importFailed()
    const databasePath = join(staging, backupDatabaseName)
    const rawStream = Readable.from(reader.readExactlyTo(bytes))
    await pipeline(rawStream, createWriteStream(databasePath, { flags: 'wx', mode: 0o600 }))

    const importedManifest = { ...manifest, importedAt: trustedImportedAt(now) }
    await writeFile(join(staging, backupManifestName), `${JSON.stringify(importedManifest, null, 2)}\n`,
      { flag: 'wx', mode: 0o600, flush: true })

    let verified
    try {
      verified = await verifyBackup(staging)
    } catch (error) {
      if (isStorageEnvironmentError(error)) throw storageUnavailable()
      throw invalidPackage()
    }

    const destination = join(backupsPath, manifest.snapshotId)
    const existing = await existingAt(destination, verified.manifest)
    if (existing) return { verified: existing, alreadyPresent: true }

    try {
      await rename(staging, destination)
      staging = undefined
    } catch (error) {
      if (error.code === 'EEXIST' || error.code === 'ENOTEMPTY' || error.code === 'EPERM') {
        const concurrent = await existingAt(destination, verified.manifest)
        if (concurrent) return { verified: concurrent, alreadyPresent: true }
        throw packageConflict()
      }
      if (isStorageEnvironmentError(error)) throw storageUnavailable()
      throw importFailed()
    }

    return {
      verified: { ...verified, databasePath: join(destination, backupDatabaseName) },
      alreadyPresent: false,
    }
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (isStorageEnvironmentError(error)) throw storageUnavailable()
    throw importFailed()
  } finally {
    if (staging && stagingParent) {
      try {
        removeStagingDirectory(staging, stagingParent)
      } catch {
        // Keep the primary import result or error private from local path details.
      }
    }
  }
}

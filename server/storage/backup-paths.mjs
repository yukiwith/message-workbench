import { realpathSync, rmSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isLocalAbsolutePath, StartupError } from '../local/directory.mjs'
import { MaintenanceError } from './migrate.mjs'
import { isStorageEnvironmentError } from './sqlite.mjs'

function localPath(path) {
  if (!isLocalAbsolutePath(path)) throw new StartupError('备份和恢复须使用本机路径。', 2)
  return path
}

export function resolveLocalPath(location, { allowMissing = false } = {}) {
  const path = localPath(resolve(location))
  try {
    return localPath(realpathSync.native(path))
  } catch (error) {
    if (!allowMissing || error.code !== 'ENOENT' || dirname(path) === path) throw error
    return join(resolveLocalPath(dirname(path), { allowMissing }), basename(path))
  }
}

export function resolveDestination(location) {
  const path = localPath(resolve(location))
  const parent = dirname(path)
  if (parent === path) throw new StartupError('备份或恢复目标须为卷内的独立目录。', 2)
  return join(resolveLocalPath(parent), basename(path))
}

export function isWithin(path, directory) {
  const difference = relative(directory, path)
  return !isAbsolute(difference) && difference !== '..' && !difference.startsWith(`..${sep}`)
}

export function removeStagingDirectory(path, parent) {
  const actual = realpathSync.native(path)
  if (actual !== path || dirname(actual) !== parent) {
    throw new StartupError('无法确认本次操作的暂存目录。', 3)
  }
  rmSync(actual, { recursive: true, force: true })
}

export function backupOperationError(error, operation) {
  if (error instanceof StartupError || error instanceof MaintenanceError || error.name === 'AbortError') return error
  if (isStorageEnvironmentError(error)) {
    return new StartupError(`${operation}所需的路径、磁盘空间或 SQLite 文件不可用。`, 3, { cause: error })
  }
  return new MaintenanceError(`${operation}失败。`, { cause: error })
}

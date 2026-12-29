import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { isSQLiteBusy } from '../storage/sqlite.mjs'

export const LOOPBACK = '127.0.0.1'
export const writerLockName = '.writer-lock.sqlite'

export class StartupError extends Error {
  constructor(message, exitCode, options) {
    super(message, options)
    this.exitCode = exitCode
  }
}

export function isLocalAbsolutePath(path) {
  if (process.platform === 'win32') return /^[a-z]:[\\/]/iu.test(path)
  return isAbsolute(path)
}

export function localDataDir(env = process.env) {
  const userData = process.platform === 'win32'
    ? env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    : join(homedir(), '.local', 'share')
  const dataDir = env.MESSAGE_WORKBENCH_DATA_DIR ?? join(userData, 'MessageWorkbench')
  if (!isLocalAbsolutePath(dataDir)) {
    throw new StartupError('MESSAGE_WORKBENCH_DATA_DIR 须为本机数据目录的绝对路径。', 2)
  }
  return dataDir
}

export function localConfig(env = process.env) {
  const portText = env.MESSAGE_WORKBENCH_PORT ?? '8787'
  const port = Number(portText)
  if (!/^\d{1,5}$/u.test(portText) || port < 1024 || port > 65535) {
    throw new StartupError('MESSAGE_WORKBENCH_PORT 须为 1024 至 65535 的整数。', 2)
  }
  return { port, dataDir: localDataDir(env) }
}

function acquireWriterLock(location) {
  const lock = new DatabaseSync(location)
  try {
    // SQLite releases this lock when the owning process exits.
    lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;')
    return lock
  } catch (error) {
    lock.close()
    throw error
  }
}

export function openExistingWriterLock(directory) {
  const path = join(directory, writerLockName)
  const details = lstatSync(path, { throwIfNoEntry: false })
  if (!details) return null
  if (!details.isFile()) throw new StartupError('本机工作台锁路径不是文件。', 3)
  return acquireWriterLock(`${pathToFileURL(path).href}?mode=rw`)
}

export function openDataDirectory(location) {
  let directory
  try {
    mkdirSync(location, { recursive: true, mode: 0o700 })
    directory = realpathSync.native(location)
    if (!isLocalAbsolutePath(directory)) throw new Error('解析后的数据目录未位于本机路径')
  } catch (error) {
    throw new StartupError(`无法创建或打开本机数据目录 ${location}`, 3, { cause: error })
  }

  let lock
  try {
    lock = acquireWriterLock(join(directory, writerLockName))
  } catch (error) {
    const message = isSQLiteBusy(error)
      ? `数据目录已被另一工作台实例占用。请退出原实例，或设置 MESSAGE_WORKBENCH_DATA_DIR 使用独立目录。\n${directory}`
      : `无法锁定数据目录。请检查本机路径和写权限。\n${directory}`
    throw new StartupError(message, 3, { cause: error })
  }

  return {
    directory,
    databasePath: join(directory, 'workbench.sqlite'),
    backupsDir: join(directory, 'backups'),
    close() {
      lock.close()
    },
  }
}

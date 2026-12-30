import { once } from 'node:events'
import { readdirSync } from 'node:fs'
import { createAccessServices } from './access/index.mjs'
import { loadBridgeKeys } from './bridge/auth.mjs'
import { ensureInitialWorkspace } from './local/bootstrap.mjs'
import { localConfig, LOOPBACK, openDataDirectory, StartupError } from './local/directory.mjs'
import { buildLocalWeb, createLocalHttp } from './local/http.mjs'
import { createSystemInterface } from './local/system-interface.mjs'
import { createLocalWeComCredentialsWriter } from './local/wecom-config.mjs'
import { pruneManagedBackupNames } from './storage/managed-backup-names.mjs'
import { sweepManagedBackups } from './storage/managed-backups.mjs'
import { MaintenanceError, migrateDatabase } from './storage/migrate.mjs'
import { assertOperationalDatabase } from './storage/restore-isolation.mjs'
import { inWriteTransaction, openSQLite } from './storage/sqlite.mjs'

function backupReviewRequired(backupsDir) {
  try {
    return readdirSync(backupsDir).length > 0
  } catch (error) {
    return error.code !== 'ENOENT'
  }
}

async function start() {
  const { port, dataDir } = localConfig()
  const directory = openDataDirectory(dataDir)
  const controller = new AbortController()
  const { signal } = controller
  const stop = () => controller.abort()
  const stopped = once(signal, 'abort')
  const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM']
  for (const event of signals) process.on(event, stop)
  const onSupervisorMessage = message => {
    if (message === 'stop') stop()
  }
  if (process.connected) {
    process.on('message', onSupervisorMessage)
    process.once('disconnect', stop)
  }

  let db
  let app
  let probe
  let access
  const dataTimers = []

  function scheduleDataWork(label, work, interval) {
    let lastErrorCode
    dataTimers.push(setInterval(() => {
      if (signal.aborted) return
      try {
        work()
        lastErrorCode = undefined
      } catch (error) {
        const code = error.code ?? error.name
        if (code !== lastErrorCode) console.error(`${label}暂未完成（${code}）`)
        lastErrorCode = code
      }
    }, interval).unref())
  }
  try {
    let bridgeKeys
    try {
      bridgeKeys = loadBridgeKeys(directory.directory)
    } catch (error) {
      if (!(error instanceof StartupError)) throw error
      console.error(`${error.message} 桥接已停用。`)
      bridgeKeys = new Map()
    }
    const files = await buildLocalWeb().catch(error => {
      throw new StartupError('网页构建失败。请执行 npm ci 后使用 npm run build 检查。', 3, { cause: error })
    })
    signal.throwIfAborted()
    console.log(`本机数据目录 ${directory.directory}`)
    try {
      db = openSQLite(directory.databasePath)
    } catch (error) {
      throw new StartupError('无法打开 SQLite 数据库。请检查数据目录写权限和磁盘空间。', 3, { cause: error })
    }
    assertOperationalDatabase(db)
    const version = await migrateDatabase(db, directory)
    signal.throwIfAborted()
    ensureInitialWorkspace(db)

    const initialized = db.prepare(`
      SELECT 1 FROM workbench_instance, schema_migrations
      WHERE singleton = 1 AND version = ?
    `)
    const check = () => initialized.get(version)
    // Verify we can open a business write transaction before reporting ready.
    if (!inWriteTransaction(db, check)) throw new MaintenanceError('无法确认数据库初始化状态。')
    access = createAccessServices(db, {
      bridgeKeys, writeWeComCredentials: createLocalWeComCredentialsWriter(),
      hasHistoricalBackups: () => backupReviewRequired(directory.backupsDir),
    })
    try {
      access.data.expireStaging()
      access.data.sweepRetention()
    } catch (error) {
      throw new MaintenanceError('无法完成启动时的数据留存检查。', { cause: error })
    }
    const sweepBackups = () => {
      sweepManagedBackups(directory.backupsDir)
      pruneManagedBackupNames(db, directory.backupsDir)
    }
    try {
      sweepBackups()
    } catch (error) {
      console.error(`本机备份留存清理暂未完成（${error.code ?? error.name}）`)
    }
    probe = check
    signal.throwIfAborted()

    app = createLocalHttp({
      port, files,
      databaseReady: () => !signal.aborted && Boolean(probe?.()),
      getAccess: () => signal.aborted ? undefined : access,
    })
    createSystemInterface({ db, directory }).register(app, () => signal.aborted ? undefined : access)
    try {
      await app.listen({ host: LOOPBACK, port })
    } catch (error) {
      if (error.code === 'EADDRINUSE') {
        throw new StartupError(`本机端口 ${port} 已被占用。请调整 MESSAGE_WORKBENCH_PORT 后重试。`, 3, { cause: error })
      }
      throw new StartupError(`无法监听 ${LOOPBACK}:${port}。请检查本机端口设置。`, 3, { cause: error })
    }
    signal.throwIfAborted()
    scheduleDataWork('工作区导出与清除', access.data.processNext, 1000)
    scheduleDataWork('暂存导出与确认凭证清理', access.data.expireStaging, 60 * 1000)
    scheduleDataWork('工作区留存清理', access.data.sweepRetention, 60 * 60 * 1000)
    scheduleDataWork('本机备份留存清理', sweepBackups, 60 * 60 * 1000)

    console.log(`本机地址 http://${LOOPBACK}:${port}`)
    console.log(`工作台就绪 · SQLite 结构 v${version} · ${directory.databasePath}`)
    if (process.connected) process.send('ready', () => {})
    await stopped
  } finally {
    for (const timer of dataTimers) clearInterval(timer)
    access = undefined
    probe = undefined
    try {
      await app?.close()
    } finally {
      try {
        db?.close()
      } finally {
        directory.close()
        for (const event of signals) process.off(event, stop)
        process.off('message', onSupervisorMessage)
        process.off('disconnect', stop)
        if (process.connected) process.disconnect()
      }
    }
  }
}

start().catch(error => {
  if (error.name === 'AbortError') {
    console.log('工作台已停止。')
    return
  }
  if (error instanceof StartupError || error instanceof MaintenanceError) {
    console.error(error.message)
    process.exitCode = error.exitCode ?? 4
    return
  }
  console.error('工作台启动失败。请检查本机数据目录和启动信息。', error.code ?? '')
  process.exitCode = 3
})

import { mkdtemp, rm } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { createSystemInterface } from '../../../server/local/system-interface.mjs'
import { createLocalHttp } from '../../../server/local/http.mjs'
import { openDataDirectory } from '../../../server/local/directory.mjs'
import { migrateDatabase } from '../../../server/storage/migrate.mjs'
import { openSQLite } from '../../../server/storage/sqlite.mjs'
import { motionDemoPassword, seedMotionFixture } from './fixture.mjs'

const previewDirectory = fileURLToPath(new URL('.', import.meta.url))
const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM']

function readPort(args) {
  if (args.includes('--help') || args.includes('-h')) return null
  let port = 43866
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    let value
    if (argument === '--port') value = args[++index]
    else if (argument.startsWith('--port=')) value = argument.slice(7)
    else throw new Error(`不支持的参数：${argument}`)
    if (value === undefined) throw new Error('--port 后需要一个端口号。')
    if (!/^\d{1,5}$/u.test(value) || Number(value) < 1024 || Number(value) > 65535) {
      throw new Error('端口须为 1024 至 65535 的整数。')
    }
    port = Number(value)
  }
  return port
}

function showHelp() {
  process.stdout.write('本地启动消息工作台外观原型\n\n用法：node preview.mjs [--port 43866]\n')
}

function hasBackups(backupsDir) {
  try { return readdirSync(backupsDir).length > 0 } catch (error) { return error.code !== 'ENOENT' }
}

async function buildPreview(releaseWorkspaceId) {
  const result = await build({
    root: previewDirectory,
    configFile: false,
    envDir: false,
    resolve: { dedupe: ['react', 'react-dom'] },
    define: { __PREVIEW_RELEASE_WORKSPACE__: JSON.stringify(releaseWorkspaceId) },
    base: '/',
    logLevel: 'error',
    build: { write: false, emptyOutDir: false },
  })
  if (!result.output?.some(file => file.fileName === 'index.html')) {
    throw new Error('原型目录缺少可构建的 index.html。')
  }
  return result.output
}

async function start() {
  const port = readPort(process.argv.slice(2))
  if (port === null) {
    showHelp()
    return
  }

  let temporaryRoot
  let directory
  let database
  let app
  let seeded
  let stopped = false
  let resolveStop
  const stopping = new Promise(resolve => { resolveStop = resolve })
  const stop = () => {
    if (stopped) return
    stopped = true
    resolveStop()
  }
  for (const signal of signals) process.once(signal, stop)

  try {
    temporaryRoot = await mkdtemp(join(tmpdir(), 'message-workbench-motion-preview-'))
    directory = openDataDirectory(join(temporaryRoot, 'data'))
    database = openSQLite(directory.databasePath)
    await migrateDatabase(database, directory)
    seeded = seedMotionFixture(database, {
      hasHistoricalBackups: () => hasBackups(directory.backupsDir),
    })
    const files = await buildPreview(seeded.workspaces.release)

    app = createLocalHttp({
      port,
      files,
      databaseReady: () => Boolean(database?.isOpen),
      getAccess: () => stopped ? undefined : seeded.access,
    })
    createSystemInterface({ db: database, directory }).register(app, () => stopped ? undefined : seeded.access)
    app.get('/favicon.ico', async (_request, reply) => reply.code(204).send())
    await app.listen({ host: '127.0.0.1', port })

    process.stdout.write(`消息工作台外观原型 http://127.0.0.1:${port}/#settings/appearance\n`)
    process.stdout.write(`演示账号 admin / ${motionDemoPassword}，成员账号 member / ${motionDemoPassword}\n`)
    process.stdout.write('所有示例数据只存在于本次启动创建的临时 SQLite 数据目录。按 Ctrl+C 后清理。\n')
    await stopping
  } finally {
    for (const signal of signals) process.off(signal, stop)
    seeded = undefined
    try {
      await app?.close()
    } finally {
      try {
        if (database?.isOpen) database.close()
      } finally {
        try {
          directory?.close()
        } finally {
          if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true })
        }
      }
    }
  }
}

start().catch(error => {
  process.stderr.write(`预览启动失败：${error.message}\n`)
  if (error.code === 'EADDRINUSE') process.stderr.write('请改用 --port 指定可用的本机端口。\n')
  process.exitCode = 1
})

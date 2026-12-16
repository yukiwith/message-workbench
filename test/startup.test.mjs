import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { promptForPassword } from '../server/local/setup.mjs'
import { assertWindowsLoopbackListener as assertLoopbackListener } from '../scripts/windows-listeners.mjs'
import { schemaMigrations } from '../server/storage/migrate.mjs'

const projectDirectory = path.resolve(import.meta.dirname, '..')
const execFileAsync = promisify(execFile)

function runTerminalPassword(chars) {
  const input = new PassThrough({ autoDestroy: false })
  const output = new PassThrough()
  let screen = ''
  input.isTTY = true
  input.isRaw = false
  input.setRawMode = value => { input.isRaw = value }
  output.on('data', chunk => { screen += chunk.toString('utf8') })

  const setup = promptForPassword({ input, output })
  input.end(chars, 'utf8')
  return { input, setup, get screen() { return screen } }
}

test('终端两次输入 Unicode 口令并保持隐藏', async () => {
  const terminal = runTerminalPassword('first🔒word\r\nfirst🔒word\r\n')
  const password = await terminal.setup
  assert.equal(password, 'first🔒word')
  assert.equal(terminal.screen.includes(password), false, '终端输出不应包含口令')
  assert.equal(terminal.input.isRaw, false)
})

test('口令输入期间 Ctrl+C 或输入结束会清理终端状态', async () => {
  const interrupted = runTerminalPassword('\u0003')
  await assert.rejects(interrupted.setup, { name: 'AbortError' })
  assert.equal(interrupted.input.isRaw, false)

  const ended = runTerminalPassword('valid-password\n')
  await assert.rejects(ended.setup, /标准输入已结束/)
  assert.equal(ended.input.isRaw, false)
})

function reservePortNumber() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(error => error ? reject(error) : resolve(address.port))
    })
  })
}

function startNpm(dataDirectory, port) {
  const child = spawn('cmd.exe', ['/d', '/s', '/c', 'npm start'], {
    cwd: projectDirectory,
    env: {
      ...process.env,
      MESSAGE_WORKBENCH_DATA_DIR: dataDirectory,
      MESSAGE_WORKBENCH_PORT: String(port),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  child.stdoutText = ''
  child.stderrText = ''
  child.outputWaiters = new Set()
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  const onData = (field, chunk) => {
    child[field] += chunk
    for (const waiter of child.outputWaiters) waiter.check()
  }
  child.stdout.on('data', chunk => onData('stdoutText', chunk))
  child.stderr.on('data', chunk => onData('stderrText', chunk))
  return child
}

function waitForOutput(child, pattern, timeoutMs = 10_000) {
  if (pattern.test(child.stdoutText) || pattern.test(child.stderrText)) return Promise.resolve()
  const safeOutput = () => `${child.stdoutText}\n${child.stderrText}`
    .replace(/初始管理员口令 [A-Za-z0-9_-]{32}/gu, '初始管理员口令 [已隐藏]')

  return new Promise((resolve, reject) => {
    const onExit = (code, signal) => {
      clearTimeout(timeout)
      child.outputWaiters.delete(waiter)
      reject(new Error(`工作台在输出目标文本前退出，code=${code}, signal=${signal}。output=${safeOutput()}`))
    }
    const waiter = {
      check() {
        if (pattern.test(child.stdoutText) || pattern.test(child.stderrText)) {
          clearTimeout(timeout)
          child.outputWaiters.delete(waiter)
          child.off('exit', onExit)
          resolve()
        }
      },
    }
    const timeout = setTimeout(() => {
      child.outputWaiters.delete(waiter)
      child.off('exit', onExit)
      reject(new Error(`等待启动输出超时。output=${safeOutput()}`))
    }, timeoutMs)
    child.outputWaiters.add(waiter)
    child.once('exit', onExit)
  })
}

function waitForExit(child, timeoutMs = 10_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('工作台子进程退出超时')), timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timeout)
      resolve({ code, signal })
    })
  })
}

function waitForLineContaining(child, prompt, timeoutMs = 10_000) {
  return waitForOutput(child, new RegExp(prompt), timeoutMs)
}

async function requestJson(url, options) {
  const response = await fetch(url, options)
  const text = await response.text()
  return { response, text, body: text ? JSON.parse(text) : null }
}

async function waitForFirstHealthResponse(baseUrl, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const health = await requestJson(`${baseUrl}/api/v1/health`, {
        signal: AbortSignal.timeout(2_000),
      })
      assert.equal(health.response.status, 200, health.text)
      assert.deepEqual(health.body, { state: 'ready' })
      return health
    } catch (error) {
      if (error?.cause?.code !== 'ECONNREFUSED') throw error
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  throw new Error('等待首次健康检查响应超时')
}

function requestJsonWithHost(url, host) {
  const target = new URL(url)
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers: { Host: host },
    }, response => {
      response.setEncoding('utf8')
      let text = ''
      response.on('data', chunk => { text += chunk })
      response.on('end', () => resolve({
        response: { status: response.statusCode },
        text,
        body: text ? JSON.parse(text) : null,
      }))
    })
    request.once('error', reject)
    request.end()
  })
}

function readStoredSetup(databasePath) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const migrations = database.prepare(
      'SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version',
    ).all()
    const user = database.prepare(
      'SELECT id, username, password_hash, created_at FROM users',
    ).get()
    const workspace = database.prepare(
      'SELECT id, name, time_zone FROM workspaces',
    ).get()
    const membership = database.prepare(
      'SELECT workspace_id, user_id, role FROM memberships',
    ).get()
    const instance = database.prepare(
      'SELECT id, singleton FROM workbench_instance',
    ).get()

    return { migrations, user, workspace, membership, instance }
  } finally {
    database.close()
  }
}

async function forceStop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return waitForExit(child)
  await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
    windowsHide: true,
    timeout: 10_000,
  }).catch(error => {
    if (child.exitCode === null && child.signalCode === null) throw error
  })
  return waitForExit(child)
}

test('Windows npm start 无 stdin 首启、持久化重启和数据目录独占锁', {
  timeout: 60_000,
  skip: process.platform !== 'win32' ? 'Windows npm start 进程回归' : false,
}, async t => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-startup-'))
  const port = await reservePortNumber()
  const baseUrl = `http://127.0.0.1:${port}`
  const children = new Set()

  t.after(async () => {
    for (const child of children) await forceStop(child).catch(() => {})
    await rm(dataDirectory, { recursive: true, force: true })
  })

  const first = startNpm(dataDirectory, port)
  children.add(first)
  first.stdin.end()
  const health = await waitForFirstHealthResponse(baseUrl)
  await waitForLineContaining(first, '工作台就绪')
  const firstOutput = first.stdoutText + first.stderrText
  assert.equal(/已自动创建管理员 admin 和默认工作区。/u.test(firstOutput), true, '首启自动创建默认管理员和工作区')
  assert.equal(/npm run workbench -- user reset-password --username admin/u.test(firstOutput), true, '非交互首启提供恢复方式')
  assert.equal(/初始管理员口令 [A-Za-z0-9_-]{32}/u.test(firstOutput), false, '非交互启动不输出生成口令')
  assert.equal(new RegExp(`127\\.0\\.0\\.1:${port}`).test(firstOutput), true, '启动输出本机回环地址')
  await assertLoopbackListener(port)

  assert.equal(health.response.status, 200, health.text)
  assert.deepEqual(health.body, { state: 'ready' })

  const home = await fetch(`${baseUrl}/`)
  assert.equal(home.status, 200)
  assert.match(await home.text(), /工作台/)

  const blockedOrigin = await requestJson(`${baseUrl}/api/v1/health`, {
    headers: { Origin: 'http://example.com' },
  })
  assert.equal(blockedOrigin.response.status, 403, blockedOrigin.text)
  assert.equal(blockedOrigin.body?.code, 'ORIGIN_DENIED')

  const blockedHost = await requestJsonWithHost(`${baseUrl}/api/v1/health`, 'example.com')
  assert.equal(blockedHost.response.status, 403, blockedHost.text)
  assert.equal(blockedHost.body?.code, 'ORIGIN_DENIED')

  assert.equal(new RegExp(dataDirectory.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(firstOutput), true,
    '启动输出本机数据目录')

  const databasePath = path.join(dataDirectory, 'workbench.sqlite')
  const initialState = readStoredSetup(databasePath)
  assert.equal(initialState.migrations.length, schemaMigrations.length)
  assert.deepEqual(initialState.migrations.map(({ version }) => version),
    schemaMigrations.map(({ version }) => version))
  assert.ok(initialState.migrations.every(({ name, checksum, applied_at }) => name && checksum && applied_at))
  assert.equal(initialState.user.username, 'admin')
  assert.match(initialState.user.password_hash, /^scrypt\$v1\$/)
  const [hashType, hashVersion, parameters, encodedSalt, encodedHash] = initialState.user.password_hash.split('$')
  assert.equal(hashType, 'scrypt')
  assert.equal(hashVersion, 'v1')
  assert.equal(parameters, 'N=32768,r=8,p=1')
  assert.equal(Buffer.from(encodedSalt, 'base64url').length, 16)
  assert.equal(Buffer.from(encodedHash, 'base64url').length, 64)
  assert.equal(initialState.workspace.name, '默认工作区')
  assert.equal(initialState.workspace.time_zone, 'Asia/Shanghai')
  assert.equal(initialState.membership.user_id, initialState.user.id)
  assert.equal(initialState.membership.workspace_id, initialState.workspace.id)
  assert.equal(initialState.membership.role, 'admin')
  assert.equal(initialState.instance.singleton, 1)

  await forceStop(first)
  children.delete(first)
  const afterFirstRestart = readStoredSetup(databasePath)
  assert.deepEqual(afterFirstRestart, initialState)

  const second = startNpm(dataDirectory, port)
  children.add(second)
  second.stdin.end()
  await waitForLineContaining(second, '工作台就绪')
  const restartedHealth = await requestJson(`${baseUrl}/api/v1/health`)
  assert.equal(restartedHealth.response.status, 200, restartedHealth.text)
  assert.deepEqual(restartedHealth.body, { state: 'ready' })
  assert.deepEqual(readStoredSetup(databasePath), initialState)

  const duplicate = startNpm(dataDirectory, await reservePortNumber())
  children.add(duplicate)
  duplicate.stdin.end()
  const duplicateExit = await waitForExit(duplicate)
  assert.equal(duplicateExit.code, 3, '同一数据目录第二实例应以代码 3 退出')
  assert.match(duplicate.stdoutText + duplicate.stderrText, /已被另一工作台实例占用/)

  const healthAfterRejection = await requestJson(`${baseUrl}/api/v1/health`)
  assert.equal(healthAfterRejection.response.status, 200, healthAfterRejection.text)
  await forceStop(second)
  children.delete(second)

  const afterForcedStop = startNpm(dataDirectory, port)
  children.add(afterForcedStop)
  afterForcedStop.stdin.end()
  await waitForLineContaining(afterForcedStop, '工作台就绪')
  assert.deepEqual(readStoredSetup(databasePath), initialState)
  const recoveredHealth = await requestJson(`${baseUrl}/api/v1/health`)
  assert.equal(recoveredHealth.response.status, 200, recoveredHealth.text)
})

import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import test from 'node:test'
import { assertWindowsLoopbackListener as assertLoopbackListener } from '../scripts/windows-listeners.mjs'
import { hashPassword } from '../server/local/setup.mjs'
import { schemaMigrations } from '../server/storage/migrate.mjs'

const execFileAsync = promisify(execFile)
const projectDirectory = path.resolve(import.meta.dirname, '..')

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

function startNpm(command, dataDirectory, port) {
  const child = spawn('cmd.exe', ['/d', '/s', '/c', command], {
    cwd: projectDirectory,
    env: {
      ...process.env,
      MESSAGE_WORKBENCH_DATA_DIR: dataDirectory,
      MESSAGE_WORKBENCH_PORT: String(port),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.outputText = ''
  child.outputWaiters = new Set()
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  const onData = chunk => {
    child.outputText += chunk
    for (const waiter of child.outputWaiters) waiter.check()
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  return child
}

function waitForOutput(child, pattern, { from = 0, timeoutMs = 20_000 } = {}) {
  if (pattern.test(child.outputText.slice(from))) return Promise.resolve()

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout)
      child.outputWaiters.delete(waiter)
      child.off('exit', onExit)
    }
    const onExit = (code, signal) => {
      cleanup()
      reject(new Error(`npm 子进程提前退出，code=${code}, signal=${signal}。output=${child.outputText}`))
    }
    const waiter = {
      check() {
        if (pattern.test(child.outputText.slice(from))) {
          cleanup()
          resolve()
        }
      },
    }
    const timeout = setTimeout(() => {
      cleanup()
      reject(new Error(`等待 npm 子进程输出超时。output=${child.outputText}`))
    }, timeoutMs)
    child.outputWaiters.add(waiter)
    child.once('exit', onExit)
  })
}

function waitForExit(child, timeoutMs = 15_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('npm 子进程退出超时')), timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timeout)
      resolve({ code, signal })
    })
  })
}

async function stopOwnedProcessTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return waitForExit(child)
  await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
    windowsHide: true,
    timeout: 10_000,
  }).catch(error => {
    if (child.exitCode === null && child.signalCode === null) throw error
  })
  return waitForExit(child)
}

function requestJson(baseUrl, route, {
  method = 'GET',
  body,
  cookie,
  csrf,
  origin = baseUrl,
  idempotencyKey,
  host,
  timeoutMs = 8_000,
} = {}) {
  const target = new URL(route, baseUrl)
  const headers = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (cookie) headers.Cookie = cookie
  if (csrf) headers['X-Workbench-CSRF'] = csrf
  if (origin !== null) headers.Origin = origin
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
  if (host) headers.Host = host

  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method,
      headers,
    }, response => {
      response.setEncoding('utf8')
      let text = ''
      response.on('data', chunk => { text += chunk })
      response.on('end', () => {
        let parsed = null
        try {
          parsed = text ? JSON.parse(text) : null
        } catch (error) {
          reject(new Error(`响应不是 JSON：${text}`, { cause: error }))
          return
        }
        resolve({ status: response.statusCode, headers: response.headers, text, body: parsed })
      })
    })
    request.setTimeout(timeoutMs, () => request.destroy(new Error(`请求超时：${method} ${route}`)))
    request.once('error', reject)
    if (body !== undefined) request.write(JSON.stringify(body))
    request.end()
  })
}

function assertProblem(result, status, code) {
  assert.equal(result.status, status, result.text)
  assert.equal(result.body?.code, code, result.text)
  assert.match(result.headers['content-type'] ?? '', /^application\/problem\+json/i)
}

function cookieFrom(response) {
  const setCookie = response.headers['set-cookie']?.[0]
  assert.ok(setCookie, '登录响应设置会话 Cookie')
  assert.match(setCookie, /HttpOnly/i)
  assert.match(setCookie, /SameSite=Strict/i)
  assert.match(setCookie, /Path=\/api\/v1/i)
  return setCookie.split(';', 1)[0]
}

async function login(baseUrl, username, password, priorCookie) {
  const response = await requestJson(baseUrl, '/api/v1/session', {
    method: 'POST',
    cookie: priorCookie,
    body: { username, password },
  })
  assert.equal(response.status, 200, response.text)
  assert.equal(response.body?.user?.username, username)
  const cookie = cookieFrom(response)
  const current = await requestJson(baseUrl, '/api/v1/session', { cookie })
  assert.equal(current.status, 200, current.text)
  assert.ok(current.body.csrfToken)
  return { cookie, csrf: current.body.csrfToken, user: current.body.user }
}

function storedUserId(databasePath, username) {
  const database = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const row = database.prepare('SELECT id FROM users WHERE username = ?').get(username)
    assert.ok(row, `本机 CLI 创建用户 ${username}`)
    return row.id
  } finally {
    database.close()
  }
}

async function addUserWhileStopped(dataDirectory, port, username, password) {
  const child = startNpm(`npm run workbench -- user add --username ${username}`, dataDirectory, port)
  try {
    await waitForOutput(child, /口令/)
    let promptOffset = child.outputText.length
    child.stdin.write(`${password}\n`)
    await waitForOutput(child, /确认.*口令|再次输入.*口令/, { from: promptOffset })
    promptOffset = child.outputText.length
    child.stdin.write(`${password}\n`)
    child.stdin.end()
    const exit = await waitForExit(child)
    assert.equal(exit.code, 0, child.outputText)
    assert.doesNotMatch(child.outputText, new RegExp(password))
    const reportedUser = /用户 ID: ([0-9a-f-]{36})/iu.exec(child.outputText)
    assert.ok(reportedUser, 'CLI 输出创建账号的 UUID')
    const userId = storedUserId(path.join(dataDirectory, 'workbench.sqlite'), username)
    assert.equal(reportedUser[1], userId)
    return userId
  } finally {
    await stopOwnedProcessTree(child).catch(() => {})
  }
}

function seedVersionOneDatabase(dataDirectory, username, password) {
  const databasePath = path.join(dataDirectory, 'workbench.sqlite')
  const database = new DatabaseSync(databasePath)
  const checksum = createHash('sha256')
    .update(schemaMigrations[0].sql.replaceAll('\r\n', '\n'))
    .digest('hex')
  const userId = randomUUID()
  const workspaceId = randomUUID()
  const instanceId = randomUUID()
  const createdAt = Date.now()

  try {
    database.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;')
    database.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY CHECK (version > 0),
        name TEXT NOT NULL,
        checksum TEXT NOT NULL CHECK (length(checksum) = 64),
        applied_at INTEGER NOT NULL
      ) STRICT;
    `)
    database.exec(schemaMigrations[0].sql)
    database.prepare('INSERT INTO schema_migrations VALUES (1, ?, ?, ?)')
      .run(schemaMigrations[0].name, checksum, createdAt)
    database.prepare(`
      INSERT INTO users (id, username, password_hash, status, created_at)
      VALUES (?, ?, ?, 'active', ?)
    `).run(userId, username, hashPassword(password), createdAt)
    database.prepare(`
      INSERT INTO workspaces (id, name, time_zone, version, created_at)
      VALUES (?, 'P5 访问测试工作区 A', 'Asia/Shanghai', 1, ?)
    `).run(workspaceId, createdAt)
    database.prepare(`
      INSERT INTO memberships (workspace_id, user_id, role, status, permissions_json, version)
      VALUES (?, ?, 'admin', 'active', ?, 1)
    `).run(workspaceId, userId, JSON.stringify([
      'connections:manage', 'data:manage', 'items:review', 'items:process', 'items:disclose',
    ]))
    database.prepare('INSERT INTO workbench_instance (singleton, id, created_at) VALUES (1, ?, ?)')
      .run(instanceId, createdAt)
    database.exec('COMMIT')
  } catch (error) {
    if (database.isTransaction) database.exec('ROLLBACK')
    throw error
  } finally {
    database.close()
  }

  return { databasePath, userId, workspaceId, instanceId, checksum }
}

function workspacePath(workspaceId, suffix = '') {
  return `/api/v1/workspaces/${workspaceId}${suffix}`
}

async function createConnection(baseUrl, admin, workspaceId, label) {
  const route = workspacePath(workspaceId, '/connections')
  const idempotencyKey = randomUUID()
  const body = { channel: 'wecom', label }
  const response = await requestJson(baseUrl, route, {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    idempotencyKey,
    body,
  })
  assert.equal(response.status, 201, response.text)
  assert.equal(response.body.status, 'binding_pending')
  assert.equal(response.body.label, label)
  const replay = await requestJson(baseUrl, route, {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    idempotencyKey,
    body,
  })
  assert.equal(replay.status, 200, replay.text)
  assert.equal(replay.body.id, response.body.id)
  const conflict = await requestJson(baseUrl, route, {
    method: 'POST',
    cookie: admin.cookie,
    csrf: admin.csrf,
    idempotencyKey,
    body: { ...body, label: `${label} 修改` },
  })
  assertProblem(conflict, 409, 'IDEMPOTENCY_CONFLICT')
  return response.body
}

async function createMembership(baseUrl, admin, workspaceId, userId) {
  const response = await requestJson(baseUrl, workspacePath(workspaceId, `/members/${userId}`), {
    method: 'PUT',
    cookie: admin.cookie,
    csrf: admin.csrf,
    body: { role: 'member', status: 'active', permissions: [], expectedVersion: null },
  })
  assert.equal(response.status, 201, response.text)
  assert.equal(response.body.userId, userId)
  assert.equal(response.body.status, 'active')
  assert.deepEqual(response.body.permissions, [])
  return response.body
}

test('npm start 会话、CSRF 与双工作区授权按接口契约隔离', { timeout: 120_000 }, async t => {
  if (process.platform !== 'win32') return t.skip('此回归验证 Windows cmd.exe 下的 npm start')

  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-access-'))
  const port = await reservePortNumber()
  const baseUrl = `http://127.0.0.1:${port}`
  const adminName = 'p5-access-admin'
  const adminPassword = 'synthetic-access-test-only'
  const userAName = 'p5-access-user-a'
  const userBName = 'p5-access-user-b'
  const userPassword = 'synthetic-member-test-only'
  const processes = new Set()

  const legacy = seedVersionOneDatabase(dataDirectory, adminName, adminPassword)

  t.after(async () => {
    for (const child of processes) await stopOwnedProcessTree(child).catch(() => {})
    await rm(dataDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })

  const firstServer = startNpm('npm start', dataDirectory, port)
  processes.add(firstServer)
  firstServer.stdin.end()
  await waitForOutput(firstServer, /工作台就绪/)
  await assertLoopbackListener(port)

  const upgradedDatabase = new DatabaseSync(legacy.databasePath, { readOnly: true })
  try {
    const migrationLedger = upgradedDatabase.prepare(
      'SELECT version, name, checksum FROM schema_migrations ORDER BY version',
    ).all().map(row => ({ ...row }))
    assert.deepEqual(migrationLedger.map(row => row.version), schemaMigrations.map(migration => migration.version))
    assert.equal(migrationLedger[0].checksum, legacy.checksum)
    assert.equal(upgradedDatabase.prepare('SELECT can_create_workspaces FROM users WHERE id = ?')
      .get(legacy.userId).can_create_workspaces, 1)
    assert.equal(upgradedDatabase.prepare('SELECT count(*) AS count FROM workspaces').get().count, 1)
  } finally {
    upgradedDatabase.close()
  }
  const snapshotDirectories = await readdir(path.join(dataDirectory, 'backups'))
  assert.equal(snapshotDirectories.length, 1)
  assert.match(snapshotDirectories[0], /^schema-v1-/u)
  const v1Snapshot = new DatabaseSync(path.join(dataDirectory, 'backups', snapshotDirectories[0], 'workbench.sqlite'), {
    readOnly: true,
  })
  try {
    const snapshotLedger = v1Snapshot.prepare(
      'SELECT version, checksum FROM schema_migrations ORDER BY version',
    ).all().map(row => ({ ...row }))
    assert.deepEqual(snapshotLedger, [{ version: 1, checksum: legacy.checksum }])
    assert.equal(v1Snapshot.prepare('SELECT count(*) AS count FROM workspaces').get().count, 1)
    assert.equal(v1Snapshot.prepare('PRAGMA table_info(users)').all()
      .some(column => column.name === 'can_create_workspaces'), false)
  } finally {
    v1Snapshot.close()
  }

  const loginWithoutOrigin = await requestJson(baseUrl, '/api/v1/session', {
    method: 'POST',
    origin: null,
    body: { username: adminName, password: adminPassword },
  })
  assertProblem(loginWithoutOrigin, 403, 'ORIGIN_DENIED')

  const firstAdminSession = await login(baseUrl, adminName, adminPassword)
  const rotatedAdminSession = await login(baseUrl, adminName, adminPassword, firstAdminSession.cookie)
  assert.notEqual(firstAdminSession.cookie, rotatedAdminSession.cookie)
  assert.notEqual(firstAdminSession.csrf, rotatedAdminSession.csrf)
  assertProblem(await requestJson(baseUrl, '/api/v1/session', { cookie: firstAdminSession.cookie }),
    401, 'LOGIN_REQUIRED')

  const currentAdminState = await requestJson(baseUrl, '/api/v1/workspaces', {
    cookie: rotatedAdminSession.cookie,
  })
  assert.equal(currentAdminState.status, 200, currentAdminState.text)
  assert.equal(currentAdminState.body.items.length, 1)
  const workspaceA = currentAdminState.body.items[0]
  assert.equal(workspaceA.name, 'P5 访问测试工作区 A')
  assert.equal(workspaceA.id, legacy.workspaceId)

  const workspaceCreateBody = { name: 'P5 访问测试工作区 B', timeZone: 'Asia/Shanghai' }
  const deniedWithoutOrigin = await requestJson(baseUrl, '/api/v1/workspaces', {
    method: 'POST',
    origin: null,
    cookie: rotatedAdminSession.cookie,
    csrf: rotatedAdminSession.csrf,
    idempotencyKey: randomUUID(),
    body: workspaceCreateBody,
  })
  assertProblem(deniedWithoutOrigin, 403, 'ORIGIN_DENIED')

  const deniedWithoutCsrf = await requestJson(baseUrl, '/api/v1/workspaces', {
    method: 'POST',
    cookie: rotatedAdminSession.cookie,
    idempotencyKey: randomUUID(),
    body: workspaceCreateBody,
  })
  assertProblem(deniedWithoutCsrf, 403, 'CSRF_FAILED')

  const createWorkspaceKey = randomUUID()
  const createdWorkspace = await requestJson(baseUrl, '/api/v1/workspaces', {
    method: 'POST',
    cookie: rotatedAdminSession.cookie,
    csrf: rotatedAdminSession.csrf,
    idempotencyKey: createWorkspaceKey,
    body: workspaceCreateBody,
  })
  assert.equal(createdWorkspace.status, 201, createdWorkspace.text)
  const workspaceB = createdWorkspace.body
  assert.equal(workspaceB.name, workspaceCreateBody.name)
  assert.equal(workspaceB.timeZone, workspaceCreateBody.timeZone)
  assert.equal(workspaceB.role, 'admin')

  const repeatedWorkspace = await requestJson(baseUrl, '/api/v1/workspaces', {
    method: 'POST',
    cookie: rotatedAdminSession.cookie,
    csrf: rotatedAdminSession.csrf,
    idempotencyKey: createWorkspaceKey,
    body: workspaceCreateBody,
  })
  assert.equal(repeatedWorkspace.status, 200, repeatedWorkspace.text)
  assert.equal(repeatedWorkspace.body.id, workspaceB.id)

  const workspaceListAfterCreate = await requestJson(baseUrl, '/api/v1/workspaces', {
    cookie: rotatedAdminSession.cookie,
  })
  assert.deepEqual(workspaceListAfterCreate.body.items.map(item => item.id).sort(),
    [workspaceA.id, workspaceB.id].sort())

  const hostDenied = await requestJson(baseUrl, '/api/v1/session', { host: 'example.com' })
  assertProblem(hostDenied, 403, 'ORIGIN_DENIED')

  const logout = await requestJson(baseUrl, '/api/v1/session', {
    method: 'DELETE',
    cookie: rotatedAdminSession.cookie,
    csrf: rotatedAdminSession.csrf,
  })
  assert.equal(logout.status, 204, logout.text)
  assertProblem(await requestJson(baseUrl, '/api/v1/session', { cookie: rotatedAdminSession.cookie }),
    401, 'LOGIN_REQUIRED')

  await stopOwnedProcessTree(firstServer)
  processes.delete(firstServer)

  const userAId = await addUserWhileStopped(dataDirectory, port, userAName, userPassword)
  const userBId = await addUserWhileStopped(dataDirectory, port, userBName, userPassword)

  const secondServer = startNpm('npm start', dataDirectory, port)
  processes.add(secondServer)
  secondServer.stdin.end()
  await waitForOutput(secondServer, /工作台就绪/)
  assertProblem(await requestJson(baseUrl, '/api/v1/session', { cookie: rotatedAdminSession.cookie }),
    401, 'LOGIN_REQUIRED')

  const admin = await login(baseUrl, adminName, adminPassword)
  const userAMembership = await createMembership(baseUrl, admin, workspaceA.id, userAId)
  const userBMembership = await createMembership(baseUrl, admin, workspaceB.id, userBId)
  assert.equal(userAMembership.role, 'member')
  assert.equal(userBMembership.role, 'member')

  const connectionA = await createConnection(baseUrl, admin, workspaceA.id, '工作区 A 测试连接')
  const connectionB = await createConnection(baseUrl, admin, workspaceB.id, '工作区 B 测试连接')
  const connectionForRevoke = await createConnection(baseUrl, admin, workspaceA.id, '待撤销测试连接')

  const unsupportedEnable = await requestJson(baseUrl,
    workspacePath(workspaceA.id, `/connections/${connectionA.id}`), {
      method: 'PATCH',
      cookie: admin.cookie,
      csrf: admin.csrf,
      body: { expectedVersion: connectionA.version, action: 'enable' },
    })
  assertProblem(unsupportedEnable, 409, 'CAPABILITY_UNAVAILABLE')

  const revokedConnection = await requestJson(baseUrl,
    workspacePath(workspaceA.id, `/connections/${connectionForRevoke.id}`), {
      method: 'PATCH',
      cookie: admin.cookie,
      csrf: admin.csrf,
      body: { expectedVersion: connectionForRevoke.version, action: 'revoke' },
    })
  assert.equal(revokedConnection.status, 200, revokedConnection.text)
  assert.equal(revokedConnection.body.status, 'revoked')

  const adminWorkspaceBeforAccess = await requestJson(baseUrl, workspacePath(workspaceA.id), {
    cookie: admin.cookie,
  })
  const connectionListABeforeAccess = await requestJson(baseUrl, workspacePath(workspaceA.id, '/connections'), {
    cookie: admin.cookie,
  })
  const connectionListBBeforeAccess = await requestJson(baseUrl, workspacePath(workspaceB.id, '/connections'), {
    cookie: admin.cookie,
  })
  assert.equal(adminWorkspaceBeforAccess.status, 200, adminWorkspaceBeforAccess.text)
  assert.equal(connectionListABeforeAccess.status, 200, connectionListABeforeAccess.text)
  assert.equal(connectionListBBeforeAccess.status, 200, connectionListBBeforeAccess.text)

  const userA = await login(baseUrl, userAName, userPassword)
  const userAWorkspaces = await requestJson(baseUrl, '/api/v1/workspaces', { cookie: userA.cookie })
  assert.equal(userAWorkspaces.status, 200, userAWorkspaces.text)
  assert.deepEqual(userAWorkspaces.body.items.map(item => item.id), [workspaceA.id])
  assert.equal((await requestJson(baseUrl, workspacePath(workspaceA.id), { cookie: userA.cookie })).status, 200)
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceB.id), { cookie: userA.cookie }),
    404, 'NOT_FOUND')

  const deniedOwnWorkspacePatch = await requestJson(baseUrl, workspacePath(workspaceA.id), {
    method: 'PATCH',
    cookie: userA.cookie,
    csrf: userA.csrf,
    body: { expectedVersion: workspaceA.version, name: 'must not be applied' },
  })
  assertProblem(deniedOwnWorkspacePatch, 403, 'FORBIDDEN')
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceA.id, '/members'), { cookie: userA.cookie }),
    403, 'FORBIDDEN')
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceB.id, '/members'), { cookie: userA.cookie }),
    404, 'NOT_FOUND')

  const userAConnections = await requestJson(baseUrl, workspacePath(workspaceA.id, '/connections'), {
    cookie: userA.cookie,
  })
  assert.equal(userAConnections.status, 200, userAConnections.text)
  assert.ok(userAConnections.body.items.some(connection => connection.id === connectionA.id))
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceA.id, '/connections'), {
    method: 'POST',
    cookie: userA.cookie,
    csrf: userA.csrf,
    idempotencyKey: randomUUID(),
    body: { channel: 'wechat', label: '越权连接' },
  }), 403, 'FORBIDDEN')
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceA.id, `/connections/${connectionA.id}`), {
    method: 'PATCH',
    cookie: userA.cookie,
    csrf: userA.csrf,
    body: { expectedVersion: connectionA.version, action: 'disable' },
  }), 403, 'FORBIDDEN')
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceB.id, '/connections'), { cookie: userA.cookie }),
    404, 'NOT_FOUND')
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceB.id, `/connections/${connectionB.id}`), {
    method: 'PATCH',
    cookie: userA.cookie,
    csrf: userA.csrf,
    body: { expectedVersion: connectionB.version, action: 'disable' },
  }), 404, 'NOT_FOUND')

  const disabledUserAMembership = await requestJson(baseUrl,
    workspacePath(workspaceA.id, `/members/${userAId}`), {
      method: 'PUT',
      cookie: admin.cookie,
      csrf: admin.csrf,
      body: {
        expectedVersion: userAMembership.version,
        role: 'member',
        status: 'disabled',
        permissions: [],
      },
    })
  assert.equal(disabledUserAMembership.status, 200, disabledUserAMembership.text)
  assert.equal(disabledUserAMembership.body.status, 'disabled')
  const userAAfterRemoval = await requestJson(baseUrl, '/api/v1/workspaces', { cookie: userA.cookie })
  assert.equal(userAAfterRemoval.status, 200, userAAfterRemoval.text)
  assert.deepEqual(userAAfterRemoval.body.items, [])
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceA.id), { cookie: userA.cookie }),
    404, 'NOT_FOUND')

  const userB = await login(baseUrl, userBName, userPassword)
  const userBWorkspaces = await requestJson(baseUrl, '/api/v1/workspaces', { cookie: userB.cookie })
  assert.equal(userBWorkspaces.status, 200, userBWorkspaces.text)
  assert.deepEqual(userBWorkspaces.body.items.map(item => item.id), [workspaceB.id])
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceA.id), { cookie: userB.cookie }),
    404, 'NOT_FOUND')
  assert.equal((await requestJson(baseUrl, workspacePath(workspaceB.id), { cookie: userB.cookie })).status, 200)

  assertProblem(await requestJson(baseUrl, workspacePath(workspaceB.id), {
    method: 'PATCH',
    cookie: userB.cookie,
    csrf: userB.csrf,
    body: { expectedVersion: workspaceB.version, name: 'must not be applied either' },
  }), 403, 'FORBIDDEN')
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceB.id, '/members'), { cookie: userB.cookie }),
    403, 'FORBIDDEN')
  const userBConnections = await requestJson(baseUrl, workspacePath(workspaceB.id, '/connections'), {
    cookie: userB.cookie,
  })
  assert.equal(userBConnections.status, 200, userBConnections.text)
  assert.ok(userBConnections.body.items.some(connection => connection.id === connectionB.id))
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceB.id, '/connections'), {
    method: 'POST',
    cookie: userB.cookie,
    csrf: userB.csrf,
    idempotencyKey: randomUUID(),
    body: { channel: 'wechat', label: '第二个越权连接' },
  }), 403, 'FORBIDDEN')
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceB.id, `/connections/${connectionB.id}`), {
    method: 'PATCH',
    cookie: userB.cookie,
    csrf: userB.csrf,
    body: { expectedVersion: connectionB.version, action: 'disable' },
  }), 403, 'FORBIDDEN')
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceA.id, '/connections'), { cookie: userB.cookie }),
    404, 'NOT_FOUND')
  assertProblem(await requestJson(baseUrl, workspacePath(workspaceA.id, `/connections/${connectionA.id}`), {
    method: 'PATCH',
    cookie: userB.cookie,
    csrf: userB.csrf,
    body: { expectedVersion: connectionA.version, action: 'disable' },
  }), 404, 'NOT_FOUND')

  const adminWorkspacesAfterAccess = await requestJson(baseUrl, '/api/v1/workspaces', { cookie: admin.cookie })
  assert.deepEqual(adminWorkspacesAfterAccess.body.items.map(({ id, name }) => ({ id, name })).sort((a, b) => a.id.localeCompare(b.id)),
    [{ id: workspaceA.id, name: workspaceA.name }, { id: workspaceB.id, name: workspaceB.name }]
      .sort((a, b) => a.id.localeCompare(b.id)))
  const connectionListAAfterAccess = await requestJson(baseUrl, workspacePath(workspaceA.id, '/connections'), {
    cookie: admin.cookie,
  })
  const connectionListBAfterAccess = await requestJson(baseUrl, workspacePath(workspaceB.id, '/connections'), {
    cookie: admin.cookie,
  })
  assert.deepEqual(connectionListAAfterAccess.body.items, connectionListABeforeAccess.body.items)
  assert.deepEqual(connectionListBAfterAccess.body.items, connectionListBBeforeAccess.body.items)
  assert.equal(connectionListAAfterAccess.body.items.find(connection => connection.id === connectionA.id).status,
    'binding_pending')
  assert.equal(connectionListAAfterAccess.body.items.find(connection => connection.id === connectionForRevoke.id).status,
    'revoked')

  const finalLogout = await requestJson(baseUrl, '/api/v1/session', {
    method: 'DELETE',
    cookie: admin.cookie,
    csrf: admin.csrf,
  })
  assert.equal(finalLogout.status, 204, finalLogout.text)
  assertProblem(await requestJson(baseUrl, '/api/v1/session', { cookie: admin.cookie }), 401, 'LOGIN_REQUIRED')
})

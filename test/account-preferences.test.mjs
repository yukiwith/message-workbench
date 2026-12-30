import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAccessServices } from '../server/access/index.mjs'
import { workspacePermissions } from '../server/access/permissions.mjs'
import { hashPassword } from '../server/local/setup.mjs'
import { createLocalAccount } from '../server/local/accounts.mjs'
import { createLocalHttp } from '../server/local/http.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { migrateDatabase, schemaMigrations } from '../server/storage/migrate.mjs'
import { openReadOnlySQLite, openSQLite } from '../server/storage/sqlite.mjs'

const port = 18796
const host = `127.0.0.1:${port}`
const origin = `http://${host}`
const password = 'test-only-preferences-password'

function aeroAppearance(tint, count) {
  return {
    preset: 'aero',
    parameters: {
      plain: { paper: '#f5f7fb' },
      flux: {
        primary: '#334695', secondary: '#5a78d3', tertiary: '#7ebbd1',
        speed: 0.34, scale: 1.6, turbulence: 0.9, lineWidth: 1.2, strength: 80, direction: 'right',
        animated: true, interactive: true,
      },
      aero: {
        primary: tint, secondary: '#7188e5', speed: 0.65, count, size: 1.4, spread: 1.3,
        strength: 72, placement: 'right', animated: true, interactive: false,
      },
      waves: {
        primary: '#445dc1', secondary: '#8188d1', tertiary: '#ecf3ff',
        speed: 0.3, amplitude: 2, scale: 0.65, tilt: 60, strength: 75,
        animated: true, interactive: true,
      },
    },
  }
}

function headers(credentials, body) {
  return {
    host,
    origin,
    ...(credentials?.cookie ? { cookie: credentials.cookie } : {}),
    ...(credentials?.csrfToken ? { 'x-workbench-csrf': credentials.csrfToken } : {}),
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
  }
}

function request(app, method, url, credentials, body) {
  return app.inject({
    method,
    url,
    headers: headers(credentials, body),
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  })
}

async function login(app, username) {
  const response = await request(app, 'POST', '/api/v1/session', undefined, { username, password })
  assert.equal(response.statusCode, 200, response.body)
  const setCookie = response.headers['set-cookie']
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(';', 1)[0]
  assert.ok(cookie)
  const current = await request(app, 'GET', '/api/v1/session', { cookie })
  assert.equal(current.statusCode, 200, current.body)
  return { cookie, csrfToken: current.json().csrfToken }
}

function createApp(db) {
  const access = createAccessServices(db)
  return createLocalHttp({
    port,
    files: [],
    databaseReady: () => db.isOpen,
    getAccess: () => access,
  })
}

test('账号偏好通过经认证的 SQLite API 局部更新、初始化导入并在重启后保留', { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-account-preferences-'))
  let db = openSQLite(path.join(directory, 'workbench.sqlite'))
  let app
  t.after(async () => {
    await app?.close().catch(() => {})
    if (db?.isOpen) db.close()
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })

  await migrateDatabase(db, {
    backupsDir: path.join(directory, 'backups'),
    migrations: schemaMigrations.filter(({ version }) => version < 12),
  })
  const admin = initializeInstance(db, {
    username: 'preferences-admin',
    passwordHash: hashPassword(password),
    workspaceName: '偏好 SQLite 验收工作区',
  })
  const member = createLocalAccount(db, {
    username: 'preferences-member',
    passwordHash: hashPassword(password),
  })
  const secondWorkspace = { id: randomUUID() }
  const createdAt = Date.now()
  db.prepare('INSERT INTO memberships (workspace_id, user_id, role, status, permissions_json) VALUES (?, ?, ?, ?, ?)')
    .run(admin.workspaceId, member.userId, 'member', 'active', '[]')
  db.prepare('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)')
    .run(secondWorkspace.id, '另一可选工作区', createdAt)
  db.prepare('INSERT INTO memberships (workspace_id, user_id, role, status, permissions_json) VALUES (?, ?, ?, ?, ?)')
    .run(secondWorkspace.id, admin.userId, 'admin', 'active', JSON.stringify(workspacePermissions))
  const preUpgradeVersion = db.prepare('SELECT max(version) AS version FROM schema_migrations').get().version
  await migrateDatabase(db, { backupsDir: path.join(directory, 'backups') })
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'user_preferences'").get(),
    '结构升级创建用户偏好表')
  const backupDirectories = await readdir(path.join(directory, 'backups'))
  const schemaBackupDirectory = backupDirectories.find(name => name.startsWith(`schema-v${preUpgradeVersion}-`))
  assert.ok(schemaBackupDirectory,
    '结构升级前保留旧库快照')
  const schemaBackup = openReadOnlySQLite(path.join(directory, 'backups', schemaBackupDirectory, 'workbench.sqlite'))
  try {
    assert.equal(schemaBackup.prepare('SELECT max(version) AS version FROM schema_migrations').get().version,
      preUpgradeVersion)
    assert.equal(schemaBackup.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'user_preferences'").get(), undefined,
      '迁移前库仍保持之前的结构')
  } finally {
    schemaBackup.close()
  }
  app = createApp(db)
  await app.ready()

  const adminSession = await login(app, 'preferences-admin')
  const memberSession = await login(app, 'preferences-member')
  const preferencesUrl = '/api/v1/account/preferences'
  const currentAppearance = aeroAppearance('#bd794a', 1050)
  const legacyAppearance = aeroAppearance('#2d5678', 500)

  const anonymousRead = await request(app, 'GET', preferencesUrl)
  assert.equal(anonymousRead.statusCode, 401)
  const anonymousWrite = await request(app, 'PATCH', preferencesUrl, undefined, { appearance: currentAppearance })
  assert.equal(anonymousWrite.statusCode, 401)
  const initial = await request(app, 'GET', preferencesUrl, adminSession)
  assert.equal(initial.statusCode, 200, initial.body)
  assert.deepEqual(initial.json(), { appearance: null, workspaceId: null })

  const csrfRejected = await app.inject({
    method: 'PATCH',
    url: preferencesUrl,
    headers: headers({ cookie: adminSession.cookie }, { appearance: currentAppearance }),
    payload: JSON.stringify({ appearance: currentAppearance }),
  })
  assert.equal(csrfRejected.statusCode, 403, csrfRejected.body)
  assert.equal(csrfRejected.json().code, 'CSRF_FAILED')
  assert.deepEqual((await request(app, 'GET', preferencesUrl, adminSession)).json(), initial.json())

  const invalidAppearance = await request(app, 'PATCH', preferencesUrl, adminSession, {
    appearance: { preset: 'unsupported-background', parameters: {} },
  })
  assert.equal(invalidAppearance.statusCode, 422, invalidAppearance.body)

  const nonMemberWorkspace = await request(app, 'PATCH', preferencesUrl, memberSession, {
    workspaceId: secondWorkspace.id,
  })
  assert.equal(nonMemberWorkspace.statusCode, 404, nonMemberWorkspace.body)
  assert.deepEqual((await request(app, 'GET', preferencesUrl, memberSession)).json(), initial.json())

  const atomicRejected = await request(app, 'PATCH', preferencesUrl, memberSession, {
    appearance: currentAppearance,
    workspaceId: secondWorkspace.id,
  })
  assert.equal(atomicRejected.statusCode, 404, atomicRejected.body)
  assert.deepEqual((await request(app, 'GET', preferencesUrl, memberSession)).json(), initial.json(),
    '拒绝无权的工作区时不会只保存同一请求中的外观')

  const saved = await request(app, 'PATCH', preferencesUrl, adminSession, {
    appearance: currentAppearance,
    workspaceId: admin.workspaceId,
  })
  assert.equal(saved.statusCode, 200, saved.body)
  assert.deepEqual(saved.json(), { appearance: currentAppearance, workspaceId: admin.workspaceId })
  const appearanceOnlyUpdate = await request(app, 'PATCH', preferencesUrl, adminSession, {
    appearance: legacyAppearance,
  })
  assert.equal(appearanceOnlyUpdate.statusCode, 200, appearanceOnlyUpdate.body)
  assert.equal(appearanceOnlyUpdate.json().workspaceId, admin.workspaceId, '外观局部更新保留已选工作区')
  const workspaceOnlyUpdate = await request(app, 'PATCH', preferencesUrl, adminSession, {
    workspaceId: secondWorkspace.id,
  })
  assert.equal(workspaceOnlyUpdate.statusCode, 200, workspaceOnlyUpdate.body)
  assert.deepEqual(workspaceOnlyUpdate.json(), { appearance: legacyAppearance, workspaceId: secondWorkspace.id })
  assert.deepEqual((await request(app, 'GET', preferencesUrl, memberSession)).json(), {
    appearance: null,
    workspaceId: null,
  }, '管理员的外观与当前工作区不向另一账号泄漏')

  const currentAppearanceSave = aeroAppearance('#b96643', 1300)
  const racedWrites = await Promise.all([
    request(app, 'PATCH', preferencesUrl, adminSession, { appearance: currentAppearanceSave }),
    request(app, 'PATCH', preferencesUrl, adminSession, { workspaceId: admin.workspaceId }),
    request(app, 'PATCH', preferencesUrl, adminSession, {
      appearance: currentAppearance,
      workspaceId: secondWorkspace.id,
      importIfMissing: true,
    }),
  ])
  for (const response of racedWrites) assert.equal(response.statusCode, 200, response.body)
  assert.deepEqual((await request(app, 'GET', preferencesUrl, adminSession)).json(), {
    appearance: currentAppearanceSave,
    workspaceId: admin.workspaceId,
  }, '并行用户保存和旧浏览器导入保留 SQLite 中显式保存的新值')

  const imported = await request(app, 'PATCH', preferencesUrl, memberSession, {
    appearance: currentAppearance,
    workspaceId: admin.workspaceId,
    importIfMissing: true,
  })
  assert.equal(imported.statusCode, 200, imported.body)
  assert.deepEqual(imported.json(), { appearance: currentAppearance, workspaceId: admin.workspaceId },
    '旧浏览器设置只填充 SQLite 中尚为空的偏好')
  const noOverwrite = await request(app, 'PATCH', preferencesUrl, memberSession, {
    appearance: legacyAppearance,
    workspaceId: secondWorkspace.id,
    importIfMissing: true,
  })
  assert.equal(noOverwrite.statusCode, 200, noOverwrite.body)
  assert.deepEqual(noOverwrite.json(), imported.json(), '旧浏览器再次导入不会覆盖 SQLite 中已有设置')

  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'user_preferences'").get(),
    '数据库含有用户偏好表')
  assert.ok(db.prepare('SELECT COUNT(*) AS count FROM user_preferences').get().count >= 2,
    'SQLite 中分别存储管理员和成员的偏好')

  await app.close()
  app = null
  db.close()
  db = openSQLite(path.join(directory, 'workbench.sqlite'))
  await migrateDatabase(db, { backupsDir: path.join(directory, 'backups') })
  app = createApp(db)
  await app.ready()
  const restartedAdmin = await login(app, 'preferences-admin')
  const restartedMember = await login(app, 'preferences-member')
  assert.deepEqual((await request(app, 'GET', preferencesUrl, restartedAdmin)).json(), {
    appearance: currentAppearanceSave,
    workspaceId: admin.workspaceId,
  })
  assert.deepEqual((await request(app, 'GET', preferencesUrl, restartedMember)).json(), imported.json())

  const snapshot = openSQLite(path.join(directory, 'workbench.sqlite'))
  snapshot.close()
})

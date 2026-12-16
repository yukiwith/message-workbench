import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAccessServices } from '../server/access/index.mjs'
import { ensureInitialWorkspace } from '../server/local/bootstrap.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'
import { migrateDatabase, schemaMigrations } from '../server/storage/migrate.mjs'

async function createTestDatabase(t) {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-bootstrap-'))
  const databasePath = path.join(dataDirectory, 'workbench.sqlite')
  let db = openSQLite(databasePath)
  await migrateDatabase(db, { backupsDir: path.join(dataDirectory, 'backups') })
  t.after(async () => {
    db?.close()
    await rm(dataDirectory, { recursive: true, force: true })
  })
  return {
    databasePath,
    get db() { return db },
    reopen() {
      db?.close()
      db = openSQLite(databasePath)
      return db
    },
  }
}

function captureOutput(isTTY) {
  let value = ''
  return {
    stream: {
      isTTY,
      write(chunk) {
        value += String(chunk)
        return true
      },
    },
    get value() { return value },
  }
}

function readBootstrapState(db) {
  return {
    users: db.prepare('SELECT id, username, password_hash, created_at, can_create_workspaces FROM users ORDER BY id').all(),
    workspaces: db.prepare('SELECT id, name, created_at FROM workspaces ORDER BY id').all(),
    memberships: db.prepare('SELECT workspace_id, user_id, role FROM memberships ORDER BY workspace_id, user_id').all(),
    instances: db.prepare('SELECT id, singleton, created_at, cursor_key FROM workbench_instance').all(),
  }
}

function initialPassword(output) {
  const match = /^初始管理员口令 ([A-Za-z0-9_-]{32})$/mu.exec(output)
  assert.ok(match, '首次交互式初始化输出 32 位管理员口令')
  return match[1]
}

test('首次初始化只创建 admin 和默认工作区；重开后凭据仍可登录且不会轮换', { timeout: 30_000 }, async t => {
  const store = await createTestDatabase(t)
  const output = captureOutput(true)
  ensureInitialWorkspace(store.db, { input: { isTTY: true }, output: output.stream })

  const password = initialPassword(output.value)
  assert.equal(output.value.includes(password), true)
  assert.equal(output.value.includes('已自动创建管理员 admin 和默认工作区。'), true)

  const firstState = readBootstrapState(store.db)
  assert.equal(firstState.users.length, 1)
  assert.equal(firstState.users[0].username, 'admin')
  assert.match(firstState.users[0].password_hash, /^scrypt\$v1\$N=32768,r=8,p=1\$/)
  const [prefix, version, parameters, encodedSalt, encodedHash] = firstState.users[0].password_hash.split('$')
  assert.equal(prefix, 'scrypt')
  assert.equal(version, 'v1')
  assert.equal(parameters, 'N=32768,r=8,p=1')
  assert.equal(Buffer.from(encodedSalt, 'base64url').length, 16)
  assert.equal(Buffer.from(encodedHash, 'base64url').length, 64)
  assert.equal(firstState.workspaces.length, 1)
  assert.equal(firstState.workspaces[0].name, '默认工作区')
  assert.equal(firstState.memberships.length, 1)
  assert.equal(firstState.memberships[0].user_id, firstState.users[0].id)
  assert.equal(firstState.memberships[0].workspace_id, firstState.workspaces[0].id)
  assert.equal(firstState.memberships[0].role, 'admin')
  assert.equal(firstState.instances.length, 1)
  assert.equal(firstState.instances[0].singleton, 1)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get().count, schemaMigrations.length)

  const restartedDb = store.reopen()
  const repeatedOutput = captureOutput(true)
  ensureInitialWorkspace(restartedDb, { input: { isTTY: true }, output: repeatedOutput.stream })
  assert.deepEqual(readBootstrapState(restartedDb), firstState)
  assert.match(repeatedOutput.value, /已使用现有账号和工作区。.*npm run workbench -- user reset-password --username admin/u)
  assert.equal(repeatedOutput.value.includes('初始管理员口令'), false)
  assert.equal(repeatedOutput.value.includes(password), false)

  const loggedIn = await createAccessServices(restartedDb).sessions.login({ username: 'admin', password })
  assert.equal(loggedIn.view.user.username, 'admin')
  assert.match(loggedIn.setCookie, /^wb_session_[A-Za-z0-9_-]+=/)
})

test('首启写入中断时回滚账号、工作区和实例记录，清除故障后可重试', { timeout: 30_000 }, async t => {
  const store = await createTestDatabase(t)
  const output = captureOutput(true)
  store.db.exec(`
    CREATE TRIGGER fail_initial_membership BEFORE INSERT ON memberships
    BEGIN SELECT RAISE(ABORT, 'intentional bootstrap test failure'); END;
  `)

  assert.throws(() => ensureInitialWorkspace(store.db, {
    input: { isTTY: true }, output: output.stream,
  }), /intentional bootstrap test failure/)
  assert.deepEqual(readBootstrapState(store.db), {
    users: [], workspaces: [], memberships: [], instances: [],
  })
  assert.equal(output.value.length, 0, '事务失败前不输出一次性口令')

  store.db.exec('DROP TRIGGER fail_initial_membership')
  const retryOutput = captureOutput(true)
  ensureInitialWorkspace(store.db, { input: { isTTY: true }, output: retryOutput.stream })
  const password = initialPassword(retryOutput.value)
  assert.equal(readBootstrapState(store.db).users.length, 1)
  const login = await createAccessServices(store.db).sessions.login({ username: 'admin', password })
  assert.equal(login.view.user.username, 'admin')
})

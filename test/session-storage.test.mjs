import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSessionService } from '../server/access/sessions.mjs'
import { hashPassword } from '../server/local/setup.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { migrateDatabase } from '../server/storage/migrate.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'

const minute = 60_000
const password = 'synthetic-session-check'

async function sessionFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'message-workbench-session-'))
  const databasePath = join(directory, 'workbench.sqlite')
  let db = openSQLite(databasePath)
  let time = Date.now()
  t.after(async () => {
    db.close()
    await rm(directory, { recursive: true, force: true })
  })
  await migrateDatabase(db, { backupsDir: join(directory, 'backups') })
  const username = 'local-session-admin'
  const { userId } = initializeInstance(db, {
    username, passwordHash: hashPassword(password), workspaceName: '授权测试',
  })
  const now = () => time
  return {
    username,
    userId,
    now,
    advance(milliseconds) { time += milliseconds },
    get database() { return db },
    service() { return createSessionService(db, { now }) },
    reopen() {
      db.close()
      db = openSQLite(databasePath)
      return createSessionService(db, { now })
    },
  }
}

test('会话摘要可跨库重开，空闲与累计过期独立生效，禁用账号后旧会话不能恢复', async t => {
  const store = await sessionFixture(t)
  let sessions = store.service()
  const first = await sessions.login({ username: store.username, password })
  const loginTime = store.now()
  const cookie = first.setCookie.split(';')[0]
  const stored = store.database.prepare('SELECT token_hash FROM sessions').get()
  assert.match(stored.token_hash, /^[a-f0-9]{64}$/u)
  assert.notEqual(stored.token_hash, cookie.split('=')[1])
  assert.equal(Date.parse(first.view.expiresAt), loginTime + 30 * minute)

  sessions = store.reopen()
  for (let index = 0; index < 24; index += 1) {
    store.advance(29 * minute)
    assert.equal(sessions.authenticate(cookie).user.id, store.userId)
  }
  store.advance(23 * minute)
  assert.equal(Date.parse(sessions.authenticate(cookie).expiresAt), loginTime + 12 * 60 * minute)
  store.advance(minute)
  assert.throws(() => sessions.authenticate(cookie), { code: 'LOGIN_REQUIRED' })

  const idle = (await sessions.login({ username: store.username, password })).setCookie.split(';')[0]
  store.advance(30 * minute)
  assert.throws(() => sessions.authenticate(idle), { code: 'LOGIN_REQUIRED' })

  const disabled = (await sessions.login({ username: store.username, password })).setCookie.split(';')[0]
  store.database.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").run(store.userId)
  await assert.rejects(sessions.login({ username: store.username, password }), { code: 'INVALID_CREDENTIALS' })
  store.database.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(store.userId)
  assert.throws(() => sessions.authenticate(disabled), { code: 'LOGIN_REQUIRED' })
})

test('登录限额覆盖并发、数据库重开和整机尝试窗口', async t => {
  const store = await sessionFixture(t)
  let sessions = store.service()
  const missing = { username: 'unknown-local-user', password }
  const attempts = await Promise.allSettled(Array.from({ length: 6 }, () => sessions.login(missing)))
  const results = attempts.map(result => result.reason?.code)
  assert.equal(results.filter(code => code === 'INVALID_CREDENTIALS').length, 5)
  assert.equal(results.filter(code => code === 'RATE_LIMITED').length, 1)
  sessions = store.reopen()
  await assert.rejects(sessions.login(missing), { code: 'RATE_LIMITED', retryAfter: 900 })

  store.advance(15 * minute + 1)
  await assert.rejects(sessions.login(missing), { code: 'INVALID_CREDENTIALS' })
  store.database.prepare(`
    WITH RECURSIVE attempts (number) AS (SELECT 1 UNION ALL SELECT number + 1 FROM attempts WHERE number < 59)
    INSERT INTO login_attempts (account_key, attempted_at, outcome)
    SELECT 'synthetic-' || number, ?, 'succeeded' FROM attempts
  `).run(store.now())
  await assert.rejects(sessions.login({ username: store.username, password }), { code: 'RATE_LIMITED', retryAfter: 900 })
})

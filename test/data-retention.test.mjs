import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAccessServices } from '../server/access/index.mjs'
import { createClearedSources } from '../server/storage/cleared-sources.mjs'
import { createExtractionQueue } from '../server/storage/extraction-queue.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { assertIntegrity, migrateDatabase } from '../server/storage/migrate.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'

const day = 24 * 60 * 60 * 1000
const today = Date.parse('2026-12-21T08:00:00Z')

test('留存按原文、待办完成和日程结束计算，到期清理阻止旧提交与迟到整理', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-retention-'))
  const databasePath = join(directory, 'workbench.sqlite')
  const backupsDir = join(directory, 'backups')
  let db = openSQLite(databasePath)
  t.after(async () => {
    if (db.isOpen) db.close()
    await rm(directory, { recursive: true, force: true })
  })
  await migrateDatabase(db, { backupsDir })
  const { userId, workspaceId } = initializeInstance(db, {
    username: 'retention-admin', passwordHash: 'test-only', workspaceName: '留存测试工作区',
  })
  let time = today
  const clock = () => time
  let access = createAccessServices(db, { now: clock })
  const second = access.workspaces.create(userId, randomUUID(), { name: '另一工作区' }).view.id
  const member = randomUUID()
  db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(member, 'retention-reader', 'test-only', today)
  access.workspaces.putMember(userId, workspaceId, member, {
    role: 'member', status: 'active', permissions: [], expectedVersion: null,
  })

  function receive(age, text, { space = workspaceId, owner = userId, item } = {}) {
    time = today - age * day
    const key = randomUUID()
    const { messageId } = access.messages.submit(owner, space, key, { text })
    const { raw_id: rawId } = db.prepare('SELECT raw_id FROM messages WHERE id = ?').get(messageId)
    const result = { messageId, rawId, key, text }
    if (item) {
      result.item = access.items.review(owner, space, messageId, randomUUID(), {
        decision: 'manual', item: { title: text, ...item }, expectedVersion: 1,
      }).view
    }
    return result
  }

  const original = receive(90, '已达默认保留期限的原文')
  const fresh = receive(89, '仍在默认保留期限内的原文')
  const removedTodo = receive(365, '已到最长保留期限的待办', { item: { kind: 'todo', action: '核对清单' } })
  const active = receive(355, '需要提醒的待办', { item: { kind: 'todo', action: '核对清单' } })
  const shared = receive(354, '成员可查看的待办', { item: { kind: 'todo', action: '核对清单' } })
  const finished = receive(150, '完成满三十天的待办', { item: { kind: 'todo', action: '核对清单' } })
  const recent = receive(150, '完成未满三十天的待办', { item: { kind: 'todo', action: '核对清单' } })
  const endedSchedule = receive(150, '结束已满三十天的日程', { item: {
    kind: 'schedule', startAt: new Date(today - 30 * day).toISOString(),
  } })
  const extendedSchedule = receive(200, '仍在举行的日程', { item: {
    kind: 'schedule', startAt: new Date(today).toISOString(), endAt: new Date(today + day).toISOString(),
  } })
  const elsewhere = receive(2, '另一工作区的原文', { space: second })

  time = today - 30 * day
  const done = access.items.complete(userId, workspaceId, finished.item.id, { expectedVersion: 1, state: 'done' })
  time = today - 29 * day
  access.items.complete(userId, workspaceId, recent.item.id, { expectedVersion: 1, state: 'done' })
  time = today
  access.items.change(userId, workspaceId, done.id, { expectedVersion: done.version, changes: { title: '到期前刚改过标题' } })
  access.messages.changeVisibility(userId, workspaceId, shared.messageId, { expectedVersion: 2, visibility: 'workspace' })

  db.prepare('INSERT INTO extractions (raw_id, content_json) VALUES (?, ?)').run(original.rawId, '{"draft":"合成草案"}')
  db.prepare(`INSERT INTO item_candidates (id, workspace_id, message_id, evidence_json, reasons_json)
    VALUES (?, ?, ?, '[]', '[]')`).run(randomUUID(), workspaceId, original.messageId)
  const queue = createExtractionQueue(db)
  queue.enqueue(workspaceId, original.rawId, today)
  const lease = queue.claim({ now: today, leaseMs: 60_000 })
  assert.equal(lease.rawId, original.rawId)

  db.prepare(`INSERT INTO audit_events (workspace_id, action, subject_id, details_json, created_at)
    VALUES (?, 'prior_event', 'opaque', '{}', ?)`).run(workspaceId, today - 180 * day)
  const oldGuard = createClearedSources(db)
  oldGuard.remember('message', ['old', 'web', 'web', 'owner', randomUUID()], today)

  assert.deepEqual(access.data.retentionStatus(userId, workspaceId).expiringItems.map(item => item.itemId),
    [active.item.id, shared.item.id])
  assert.deepEqual(access.data.retentionStatus(member, workspaceId).expiringItems.map(item => item.itemId), [shared.item.id])

  access.data.sweepRetention()
  assert.throws(() => access.items.recordExtraction(lease, 1, {}), { code: 'NOT_FOUND' })
  for (const removed of [original, removedTodo, finished, endedSchedule]) {
    assert.throws(() => access.messages.get(userId, workspaceId, removed.messageId), { code: 'NOT_FOUND' })
    assert.throws(() => access.messages.submit(userId, workspaceId, removed.key, { text: removed.text }), { code: 'SOURCE_CLEARED' })
    assert.equal(db.prepare('SELECT 1 FROM message_history WHERE message_id = ?').get(removed.messageId), undefined)
  }
  for (const preserved of [fresh, active, shared, recent, extendedSchedule]) {
    assert.equal(access.messages.get(userId, workspaceId, preserved.messageId).text, preserved.text)
  }
  assert.equal(access.messages.get(userId, second, elsewhere.messageId).text, elsewhere.text)
  assert.equal(db.prepare('SELECT count(*) AS count FROM extraction_jobs').get().count, 0)
  assert.equal(db.prepare('SELECT count(*) AS count FROM extractions').get().count, 0)
  assert.equal(db.prepare('SELECT count(*) AS count FROM item_candidates').get().count, 0)
  assert.equal(db.prepare("SELECT id FROM audit_events WHERE action = 'prior_event'").get(), undefined)
  const audit = db.prepare("SELECT workspace_id, details_json FROM audit_events WHERE action = 'data.retention'").get()
  const details = JSON.parse(audit.details_json)
  assert.equal(audit.workspace_id, workspaceId)
  assert.equal(details.counts.rawMessages, 4)
  assert.deepEqual(new Set(details.messageIds), new Set([original, removedTodo, finished, endedSchedule].map(row => row.messageId)))
  const guards = db.prepare('SELECT source_hash, expires_at FROM cleared_sources').all()
  assert.equal(guards.length, 4)
  assert.ok(guards.every(guard => /^[A-Za-z0-9_-]{43}$/u.test(guard.source_hash) && guard.expires_at === today + 30 * day))
  assert.ok(!audit.details_json.includes(original.text) && !audit.details_json.includes(original.key))
  assertIntegrity(db)

  db.close()
  db = openSQLite(databasePath)
  access = createAccessServices(db, { now: clock })
  assert.throws(() => access.messages.submit(userId, workspaceId, original.key, { text: original.text }), { code: 'SOURCE_CLEARED' })
  time = today + 30 * day
  assert.equal(access.messages.submit(userId, workspaceId, original.key, { text: original.text }).duplicate, false)
})

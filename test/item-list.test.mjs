import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { registerAccessRoutes } from '../server/access/routes.mjs'
import { createAccessServices } from '../server/access/index.mjs'
import { hashPassword } from '../server/access/password.mjs'
import { initializeInstance } from '../server/storage/initialize.mjs'
import { migrateDatabase } from '../server/storage/migrate.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'

const password = 'item-list-test-password'

async function openItemListApp(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'message-workbench-item-list-'))
  const db = openSQLite(path.join(directory, 'workbench.sqlite'))
  await migrateDatabase(db, { backupsDir: path.join(directory, 'backups') })
  const owner = initializeInstance(db, {
    username: 'item-list-owner',
    passwordHash: hashPassword(password),
    workspaceName: '事项列表测试',
  })
  const access = createAccessServices(db)
  const app = Fastify()
  registerAccessRoutes(app, () => access)
  await app.ready()
  const loginCache = new Map()

  t.after(async () => {
    await app.close()
    if (db.isOpen) db.close()
    await rm(directory, { recursive: true, force: true })
  })

  async function login(username) {
    if (loginCache.has(username)) return loginCache.get(username)
    const result = await access.sessions.login({ username, password })
    const session = { cookie: result.setCookie.split(';', 1)[0] }
    loginCache.set(username, session)
    return session
  }

  async function createMember(username) {
    const userId = randomUUID()
    db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(userId, username, hashPassword(password), Date.now())
    access.workspaces.putMember(owner.userId, owner.workspaceId, userId, {
      expectedVersion: null,
      role: 'member',
      status: 'active',
      permissions: [],
    })
    return { userId, ...(await login(username)) }
  }

  async function getItems(session, query) {
    const params = new URLSearchParams(query)
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/workspaces/${owner.workspaceId}/items?${params}`,
      headers: { cookie: session.cookie },
    })
    return { status: response.statusCode, body: response.json() }
  }

  function addItem({
    id,
    ownerUserId = owner.userId,
    visibility = 'workspace',
    kind,
    title = id,
    fields,
    dueAt = null,
    startAt = null,
    endAt = null,
    completionState = null,
    source = 'web',
    text = `${title} 原文摘要`,
    receivedAt = Date.now(),
    confirmedAt = Date.now(),
  }) {
    const messageId = `message_${id}`
    const rawId = Number(db.prepare(`
      INSERT INTO raw_messages (
        workspace_id, channel_id, connection_id, conversation_id, external_message_id,
        sender_id, occurred_at, original_text, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      owner.workspaceId, source, `connection_${source}`, `conversation_${id}`, `external_${id}`,
      ownerUserId, receivedAt, text, receivedAt,
    ).lastInsertRowid)
    db.prepare(`
      INSERT INTO messages (id, workspace_id, raw_id, owner_user_id, parse_time_zone, visibility)
      VALUES (?, ?, ?, ?, 'Asia/Shanghai', ?)
    `).run(messageId, owner.workspaceId, rawId, ownerUserId, visibility)
    const storedFields = { ...fields }
    db.prepare(`
      INSERT INTO items (
        id, workspace_id, message_id, kind, title, fields_json, evidence_json,
        due_at, start_at, end_at, completion_state, confirmed_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?)
    `).run(
      id, owner.workspaceId, messageId, kind, title, JSON.stringify(storedFields),
      dueAt, startAt, endAt, completionState, confirmedAt, confirmedAt,
    )
    return { id, messageId }
  }

  return { app, access, db, owner, login, createMember, getItems, addItem }
}

test('GET items enforces visibility, filters before cursor paging, and returns source context', async t => {
  const store = await openItemListApp(t)
  const peer = await store.createMember('item-list-peer')
  const due = Date.parse('2026-04-01T00:00:00.000Z')
  store.addItem({
    id: 'todo_a', kind: 'todo', title: 'alpha task', fields: { action: 'ship', assignee: null },
    dueAt: due, completionState: 'open', source: 'wecom', text: 'alpha original text',
  })
  store.addItem({
    id: 'todo_private', kind: 'todo', title: 'private task', visibility: 'private',
    fields: { action: 'hidden', assignee: null }, dueAt: due + 1000, completionState: 'open',
  })
  store.addItem({
    id: 'todo_b', kind: 'todo', title: 'bravo task', fields: { action: 'review', assignee: null },
    dueAt: due + 2000, completionState: 'open', source: 'web',
  })
  store.addItem({
    id: 'todo_b2', kind: 'todo', title: 'bravo second task', fields: { action: 'check', assignee: null },
    dueAt: due + 2000, completionState: 'open', source: 'web',
  })
  store.addItem({
    id: 'todo_c', kind: 'todo', title: 'charlie task', fields: { action: 'check', assignee: null },
    dueAt: due + 3000, completionState: 'done', source: 'wechat',
  })
  store.addItem({
    id: 'todo_null', kind: 'todo', title: 'no due date', fields: { action: 'follow up', assignee: null },
    completionState: 'open',
  })

  const first = await store.getItems(await store.login('item-list-owner'), { kind: 'todo', limit: '2' })
  assert.equal(first.status, 200)
  assert.deepEqual(first.body.items.map(item => item.id), ['todo_a', 'todo_private'])
  assert.ok(first.body.nextCursor)
  assert.equal(first.body.items[0].source, 'wecom')
  assert.equal(first.body.items[0].snippet, 'alpha original text')
  assert.equal(first.body.items[0].ownerUserId, store.owner.userId)
  assert.ok(first.body.items[0].receivedAt)
  const changedFilterWithCursor = await store.getItems(await store.login('item-list-owner'), {
    kind: 'todo', source: 'web', limit: '2', cursor: first.body.nextCursor,
  })
  assert.equal(changedFilterWithCursor.status, 400)
  assert.equal(changedFilterWithCursor.body.code, 'INVALID_CURSOR')

  const second = await store.getItems(await store.login('item-list-owner'), {
    kind: 'todo', limit: '2', cursor: first.body.nextCursor,
  })
  assert.deepEqual(second.body.items.map(item => item.id), ['todo_b', 'todo_b2'])
  const finalPage = await store.getItems(await store.login('item-list-owner'), {
    kind: 'todo', limit: '2', cursor: second.body.nextCursor,
  })
  assert.deepEqual(finalPage.body.items.map(item => item.id), ['todo_c', 'todo_null'])
  assert.equal(finalPage.body.nextCursor, null)

  const visibleToPeer = await store.getItems(peer, { kind: 'todo', limit: '100' })
  assert.deepEqual(visibleToPeer.body.items.map(item => item.id), ['todo_a', 'todo_b', 'todo_b2', 'todo_c', 'todo_null'])
  assert.equal(visibleToPeer.body.items.some(item => item.id === 'todo_private'), false)

  const filtered = await store.getItems(peer, { kind: 'todo', q: 'alpha', source: 'wecom' })
  assert.deepEqual(filtered.body.items.map(item => item.id), ['todo_a'])
  assert.equal((await store.getItems(peer, { kind: 'todo', q: 'alpha', source: 'wechat' })).body.items.length, 0)
})

test('GET items applies member-specific notification state, workspace-local today, and schedule overlap', async t => {
  const store = await openItemListApp(t)
  const peer = await store.createMember('item-list-reader')
  const now = Date.now()

  const notification = store.addItem({
    id: 'notification_shared', kind: 'notification', title: 'notice',
    fields: { summary: 'review this', priority: 'P2' }, source: 'wechat',
  })
  store.access.items.markReading(store.owner.userId, store.owner.workspaceId, notification.id, { read: true })
  const ownerRead = await store.getItems(await store.login('item-list-owner'), {
    kind: 'notification', state: 'read',
  })
  assert.deepEqual(ownerRead.body.items.map(item => item.id), ['notification_shared'])
  assert.ok(ownerRead.body.items[0].readAt)
  const peerUnread = await store.getItems(peer, { kind: 'notification', state: 'unread' })
  assert.deepEqual(peerUnread.body.items.map(item => item.id), ['notification_shared'])
  assert.equal(peerUnread.body.items[0].readAt, null)
  assert.equal((await store.getItems(peer, { kind: 'notification', state: 'read' })).body.items.length, 0)

  store.addItem({
    id: 'todo_today_open', kind: 'todo', fields: { action: 'today', assignee: null },
    dueAt: now, completionState: 'open',
  })
  store.addItem({
    id: 'todo_today_done', kind: 'todo', fields: { action: 'done', assignee: null },
    dueAt: now, completionState: 'done',
  })
  store.addItem({
    id: 'todo_other_day', kind: 'todo', fields: { action: 'later', assignee: null },
    dueAt: now + 36 * 60 * 60 * 1000, completionState: 'open',
  })
  const today = await store.getItems(await store.login('item-list-owner'), { kind: 'todo', state: 'today' })
  assert.deepEqual(today.body.items.map(item => item.id), ['todo_today_open'])

  const from = Date.parse('2026-04-10T00:00:00.000Z')
  const to = Date.parse('2026-04-11T00:00:00.000Z')
  store.addItem({
    id: 'schedule_crossing', kind: 'schedule', fields: { summary: 'crosses start' },
    startAt: from - 60_000, endAt: from + 60_000, source: 'wecom',
  })
  store.addItem({
    id: 'schedule_ends_at_from', kind: 'schedule', fields: { summary: 'ends at start' },
    startAt: from - 120_000, endAt: from,
  })
  store.addItem({
    id: 'schedule_starts_at_to', kind: 'schedule', fields: { summary: 'starts at end' },
    startAt: to, endAt: to + 60_000,
  })
  store.addItem({
    id: 'schedule_no_end', kind: 'schedule', fields: { summary: 'point in range' },
    startAt: from + 60_000,
  })
  store.addItem({
    id: 'schedule_at_from', kind: 'schedule', fields: { summary: 'instant at inclusive start' },
    startAt: from, endAt: from,
  })
  store.addItem({
    id: 'schedule_at_to', kind: 'schedule', fields: { summary: 'instant at exclusive end' },
    startAt: to, endAt: to,
  })
  const schedules = await store.getItems(await store.login('item-list-owner'), {
    kind: 'schedule', from: new Date(from).toISOString(), to: new Date(to).toISOString(), source: 'wecom',
  })
  assert.deepEqual(schedules.body.items.map(item => item.id), ['schedule_crossing'])
  const allSchedules = await store.getItems(await store.login('item-list-owner'), {
    kind: 'schedule', from: new Date(from).toISOString(), to: new Date(to).toISOString(),
  })
  assert.deepEqual(allSchedules.body.items.map(item => item.id), ['schedule_crossing', 'schedule_at_from', 'schedule_no_end'])

  const tooWide = await store.getItems(await store.login('item-list-owner'), {
    kind: 'schedule', from: '2026-01-01T00:00:00.000Z', to: '2026-04-05T00:00:00.000Z',
  })
  assert.equal(tooWide.status, 422)
  const nonUtc = await store.getItems(await store.login('item-list-owner'), {
    kind: 'schedule', from: '2026-04-10T00:00:00+00:00', to: '2026-04-11T00:00:00Z',
  })
  assert.equal(nonUtc.status, 422)
})

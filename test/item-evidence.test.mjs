import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAccessServices } from '../server/access/index.mjs'
import { evidenceTimestamp } from '../server/core/source-time.mjs'
import { localDayRange } from '../shared/time.mjs'
import { ensureInitialWorkspace } from '../server/local/bootstrap.mjs'
import { createExtractionQueue } from '../server/storage/extraction-queue.mjs'
import { migrateDatabase } from '../server/storage/migrate.mjs'
import { openSQLite } from '../server/storage/sqlite.mjs'

const anchor = '2026-12-15T02:00:00.000Z'
const raw = '🚀 发布前请陈工在明天 18:00 前重跑构建，并确认结果。'
const content = {
  kind: 'todo', title: '重跑发布构建', action: '重跑构建，并确认结果',
  assignee: { displayName: '陈工', userId: null }, dueAt: '2026-12-16T10:00:00.000Z',
}

function sourceEvidence(field, quote) {
  const start = raw.indexOf(quote)
  return { field, origin: 'source', quote, start, end: start + quote.length }
}

function organizerDraft(action = content.action) {
  return {
    schemaVersion: 1, disposition: 'candidate', item: { ...content, action }, reasons: [],
    evidence: [sourceEvidence('title', '重跑构建'), sourceEvidence('action', action),
      sourceEvidence('assignee', '陈工'), sourceEvidence('dueAt', '明天 18:00')],
  }
}

async function store(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'wb-item-evidence-'))
  const db = openSQLite(path.join(directory, 'workbench.sqlite'))
  t.after(async () => {
    db.close()
    await rm(directory, { recursive: true, force: true })
  })
  await migrateDatabase(db, { backupsDir: path.join(directory, 'backups') })
  ensureInitialWorkspace(db, { input: {}, output: { write() {} } })
  const at = Date.parse('2026-12-16T02:00:00.000Z')
  const access = createAccessServices(db, { now: () => at })
  const queue = createExtractionQueue(db)
  const { user_id: userId, workspace_id: workspaceId } = db.prepare('SELECT user_id, workspace_id FROM memberships').get()

  function submit(occurredAt, text = raw) {
    return access.messages.submit(userId, workspaceId, randomUUID(), { text, occurredAt }).messageId
  }

  function get(messageId) {
    return access.messages.get(userId, workspaceId, messageId)
  }

  function claim(messageId) {
    const { raw_id: rawId } = db.prepare('SELECT raw_id FROM messages WHERE id = ?').get(messageId)
    queue.enqueue(workspaceId, rawId, at)
    return queue.claim({ leaseMs: 60_000, now: at })
  }

  function organized(messageId, draft) {
    return access.items.recordExtraction(claim(messageId), get(messageId).version, draft)
  }

  function review(messageId, body) {
    return access.items.review(userId, workspaceId, messageId, randomUUID(), {
      expectedVersion: get(messageId).version, expectedItemVersion: get(messageId).item?.version, ...body,
    }).view
  }

  return { access, userId, workspaceId, submit, get, claim, organized, review }
}

test('原文证据用 UTF-16 位置和收件时区核对，修订只替换涉及的字段依据', async t => {
  const { access, userId, workspaceId, submit, get, organized, review } = await store(t)
  const messageId = submit(anchor)
  access.workspaces.change(userId, workspaceId, { expectedVersion: 1, timeZone: 'America/Los_Angeles' })
  assert.equal(organized(messageId, organizerDraft()).processingState, 'settled')
  const first = get(messageId)
  const itemId = first.item.id
  const dueEvidence = sourceEvidence('dueAt', '明天 18:00')
  assert.equal(first.sourceInfo.parseTimeZone, 'Asia/Shanghai')
  assert.equal(first.item.dueAt, content.dueAt)
  assert.deepEqual(first.item.evidence.find(entry => entry.field === 'dueAt'), dueEvidence)

  const revised = access.items.change(userId, workspaceId, itemId, {
    expectedVersion: 1, changes: { title: '发布重跑任务' },
  })
  assert.equal(revised.contentVersion, 2)
  assert.equal(revised.evidence.find(entry => entry.field === 'title').origin, 'manual')
  assert.deepEqual(revised.evidence.find(entry => entry.field === 'dueAt'), dueEvidence)
  const done = access.items.complete(userId, workspaceId, itemId, { expectedVersion: 2, state: 'done' })
  assert.deepEqual([done.version, done.contentVersion], [3, 2])

  const rerun = organized(messageId, organizerDraft('重跑构建'))
  const pending = get(messageId)
  assert.equal(pending.item.action, content.action)
  assert.equal(pending.candidate.id, rerun.candidateId)
  assert.equal(pending.candidate.item.title, done.title)
  assert.throws(() => review(messageId, { decision: 'apply_candidate', candidateId: randomUUID() }), { code: 'CANDIDATE_STALE' })

  const retained = review(messageId, { decision: 'manual', item: { ...content, title: done.title } })
  assert.equal(retained.version, 3)
  assert.equal(get(messageId).candidate, null)
  assert.deepEqual(retained.evidence, done.evidence)

  const nextRun = organized(messageId, organizerDraft('重跑构建'))
  const confirmed = review(messageId, { decision: 'apply_candidate', candidateId: nextRun.candidateId })
  assert.equal(confirmed.id, itemId)
  assert.equal(confirmed.action, '重跑构建')
  assert.equal(confirmed.completionState, 'done')
  assert.deepEqual([confirmed.version, confirmed.contentVersion], [4, 3])

  const cleared = access.items.change(userId, workspaceId, itemId, { expectedVersion: 4, changes: { dueAt: null } })
  assert.ok(!cleared.evidence.some(entry => entry.field === 'dueAt'))
  const history = access.messages.history(userId, workspaceId, messageId).items
  const revision = history.find(entry => entry.action === 'item_updated' && entry.version === 5)
  assert.deepEqual(revision.changedFields, [{ field: 'dueAt', before: content.dueAt, after: null, beforeEvidence: dueEvidence, afterEvidence: null }])
  assert.ok(history.some(entry => entry.actor.type === 'system' && entry.action === 'extraction.completed'))
})

test('不可靠的发送时间和错位引用都需复核，人工确认后不接受迟到的整理结果', async t => {
  const { access, submit, get, claim, organized, review } = await store(t)
  const unknown = submit(null)
  assert.equal(get(unknown).reviewReason, 'AMBIGUOUS_TIME')
  const result = organized(unknown, organizerDraft())
  assert.equal(get(unknown).item, null)
  assert.deepEqual(get(unknown).candidate.reasons, ['AMBIGUOUS_TIME'])
  assert.throws(() => review(unknown, { decision: 'apply_candidate', candidateId: result.candidateId }), { code: 'INVALID_INPUT' })
  const lease = claim(unknown)
  const confirmed = review(unknown, { decision: 'manual', item: content })
  assert.equal(confirmed.evidence.find(entry => entry.field === 'dueAt').origin, 'manual')
  assert.throws(() => access.items.recordExtraction(lease, get(unknown).version, organizerDraft()), { code: 'CANDIDATE_STALE' })
  assert.equal(get(unknown).item.id, confirmed.id)

  const mismatched = submit(anchor)
  const forged = organizerDraft()
  forged.evidence[0].start--
  organized(mismatched, forged)
  assert.equal(get(mismatched).reviewReason, 'INSUFFICIENT_EVIDENCE')
  assert.equal(get(mismatched).item, null)

  const ungrounded = submit(anchor)
  const missingTitleEvidence = organizerDraft()
  missingTitleEvidence.item.title = '删除客户账户'
  organized(ungrounded, missingTitleEvidence)
  assert.equal(get(ungrounded).reviewReason, 'INSUFFICIENT_EVIDENCE')
  assert.equal(get(ungrounded).item, null)
})

test('时间证据处理跨日、持续时长和夏令时折返', () => {
  const context = { occurredAt: Date.parse(anchor), timeZone: 'Asia/Shanghai' }
  const start = evidenceTimestamp('2026 年 12 月 19 日 23:30', context)
  assert.equal(new Date(start).toISOString(), '2026-12-19T15:30:00.000Z')
  assert.equal(evidenceTimestamp('至 次日 00:30', { ...context, verifiedStart: start }), start + 60 * 60_000)
  assert.equal(evidenceTimestamp('预计半小时', { ...context, verifiedStart: start }), start + 30 * 60_000)
  assert.equal(evidenceTimestamp('明天 18:00 或 20:00', context), null)
  assert.equal(evidenceTimestamp('2026-11-01 01:30', { ...context, timeZone: 'America/New_York' }), null)
  assert.deepEqual(localDayRange(Date.parse('2026-11-01T19:00:00Z'), 'America/New_York').map(value => new Date(value).toISOString()), [
    '2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z',
  ])
})

test('调整日程开始时刻时，保留结束时刻并修订失效的时长证据', async t => {
  const { access, userId, workspaceId, submit, get, organized } = await store(t)
  const text = '预约已确认，2026 年 12 月 18 日 14:30 到服务大厅办理，预计半小时。'
  const messageId = submit(anchor, text)
  const startAt = '2026-12-18T06:30:00.000Z'
  const endAt = '2026-12-18T07:00:00.000Z'
  const evidence = [
    ['title', '到服务大厅办理'], ['startAt', '2026 年 12 月 18 日 14:30'], ['endAt', '预计半小时'],
  ].map(([field, quote]) => ({
    field, origin: 'source', quote, start: text.indexOf(quote), end: text.indexOf(quote) + quote.length,
  }))
  organized(messageId, {
    schemaVersion: 1, disposition: 'candidate', reasons: [], evidence,
    item: { kind: 'schedule', title: '服务大厅预约', startAt, endAt },
  })
  const item = get(messageId).item
  const revised = access.items.change(userId, workspaceId, item.id, {
    expectedVersion: item.version, changes: { startAt: '2026-12-18T06:00:00.000Z' },
  })
  assert.equal(revised.endAt, endAt)
  const endEvidence = revised.evidence.find(entry => entry.field === 'endAt')
  assert.equal(endEvidence.origin, 'manual')
  const history = access.messages.history(userId, workspaceId, messageId).items.find(entry => entry.action === 'item_updated')
  assert.deepEqual(history.changedFields.find(change => change.field === 'endAt'), {
    field: 'endAt', before: endAt, after: endAt, beforeEvidence: evidence[2], afterEvidence: endEvidence,
  })
})

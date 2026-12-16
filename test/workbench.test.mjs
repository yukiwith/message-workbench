import assert from 'node:assert/strict'
import test from 'node:test'
import {
  fixtureAdapters, fixtureConnections, wechatEvent, wecomEvent, wecomFixtureAdapter,
} from '../server/channels/fixtures.mjs'
import { openWorkbench } from '../server/core/workbench.mjs'

const releaseDraft = {
  kind: 'todo',
  title: '修复发布构建',
  action: '补上配置文件并重跑构建',
  quote: '补上配置文件并重跑构建',
  dueAt: '2026-12-15T10:00:00.000Z',
}

function openFixture(t, options = {}) {
  const workbench = openWorkbench({ adapters: fixtureAdapters, connections: fixtureConnections, ...options })
  t.after(() => workbench.close())
  return workbench
}

test('同一工作区接受来自两个渠道的同名外部消息标识', t => {
  const workbench = openFixture(t)
  const release = workbench.receive('wecom-demo', wecomEvent)
  const reading = workbench.receive('wechat-demo', { ...wechatEvent, conversationId: wecomEvent.room })

  assert.notEqual(release.rawId, reading.rawId)
  const inbox = workbench.listInbox('demo')
  assert.equal(inbox.length, 2)
  assert.deepEqual(inbox.map(item => item.channelId).sort(), ['wechat', 'wecom'])
})

test('消息重投和相同整理结果幂等，同 ID 的不同原文保留首次记录', t => {
  const workbench = openFixture(t)
  const first = workbench.receive('wecom-demo', wecomEvent)
  const replay = workbench.receive('wecom-demo', wecomEvent)

  assert.equal(first.inserted, true)
  assert.deepEqual(replay, { ...first, inserted: false })
  assert.throws(() => workbench.receive('wecom-demo', { ...wecomEvent, content: '另一段原文' }), /发生冲突/)
  assert.equal(workbench.listInbox('demo')[0].originalText, wecomEvent.content)

  assert.equal(workbench.applyExtraction('demo', first.rawId, releaseDraft).inserted, true)
  assert.equal(workbench.applyExtraction('demo', first.rawId, releaseDraft).inserted, false)
  assert.throws(() => workbench.applyExtraction('demo', first.rawId, { ...releaseDraft, title: '修改结果' }), /已有不同/)
})

test('证据失配或日程倒序时不入库，原文可继续复核', t => {
  const workbench = openFixture(t)
  const { rawId } = workbench.receive('wecom-demo', wecomEvent)

  assert.throws(() => workbench.applyExtraction('demo', rawId, { ...releaseDraft, quote: '原文没有的证据' }), /引文/)
  assert.throws(() => workbench.applyExtraction('demo', rawId, {
    kind: 'schedule', title: '构建', quote: '重跑构建',
    startAt: '2026-12-15T10:00:00.000Z', endAt: '2026-12-15T09:00:00.000Z',
  }), /结束时间/)
  assert.equal(workbench.listInbox('demo')[0].result, null)

  const result = workbench.applyExtraction('demo', rawId, { kind: 'unprocessed', reason: '需人工复核' })
  assert.equal(result.result.kind, 'unprocessed')
  assert.equal(workbench.listInbox('demo')[0].rawId, rawId)
})

test('工作区根据连接绑定，隔离读取和写入', t => {
  const workbench = openFixture(t, {
    connections: [...fixtureConnections, { id: 'other-wecom', workspaceId: 'other', channelId: 'wecom' }],
  })
  const { rawId } = workbench.receive('wecom-demo', { ...wecomEvent, workspaceId: 'other' })
  workbench.receive('other-wecom', wecomEvent)

  assert.throws(() => workbench.applyExtraction('other', rawId, releaseDraft), /未找到/)
  assert.equal(workbench.listInbox('demo')[0].rawId, rawId)
  assert.equal(workbench.listInbox('other').length, 1)
  assert.notEqual(workbench.listInbox('other')[0].rawId, rawId)
})

test('只注册一个适配器时仍能接收该渠道消息', t => {
  const workbench = openFixture(t, {
    adapters: [wecomFixtureAdapter],
    connections: [fixtureConnections[0]],
  })
  assert.throws(() => workbench.receive('wechat-demo', wechatEvent), /未启用/)
  assert.equal(workbench.receive('wecom-demo', wecomEvent).inserted, true)
})

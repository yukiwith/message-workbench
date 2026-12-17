import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLiveDirectBridge } from '../server/bridge/live-direct.mjs'

function fixture(t, { channel = 'wecom', acceptUndatedLiveWeCom = false, failingPath = null } = {}) {
  const instant = Date.parse('2026-12-17T06:00:00.000Z')
  const authorizationVersion = 5
  const calls = []
  let context
  const client = {
    async request(method, path, body) {
      calls.push({ method, path, body })
      if (failingPath && path.endsWith(failingPath)) throw Object.assign(new Error('maintenance'), { status: 503 })
      if (path.endsWith('/state')) return { status: 200, data: { authorizationVersion, status: 'enabled' } }
      if (path.endsWith('/events')) {
        context = body.replyContextRef
        return { status: 201, data: { deliveryId: 'delivery', disposition: 'stored', duplicate: false } }
      }
      if (path.endsWith('/consume')) {
        return { status: 200, data: { attemptId: body.attemptId, replyContextRef: context, text: '已收到，原文已保存。',
          expiresAt: new Date(instant + 1_000).toISOString() } }
      }
      return { status: 200, data: { state: body.outcome } }
    },
  }
  const bridge = createLiveDirectBridge({
    client, connectionId: 'connection', channel, providerAccountId: 'account', senderId: 'owner',
    gatewayVersion: 'Gateway', pluginVersion: 'Provider', acceptUndatedLiveWeCom,
    verifiedAt: new Date(instant).toISOString(), now: () => instant,
  })
  t.after(() => bridge.stop())
  return {
    bridge, calls, instant,
    message: {
      providerSenderId: 'owner', providerConversationId: 'owner', providerMessageId: 'provider-message',
      occurredAt: null, receivedAt: instant, text: '真实私聊样例',
      async reply(text) { calls.push({ method: 'provider_reply', text }) },
    },
  }
}

test('temporary live WeCom accepts only its authorized current private callback and replies after permit consumption', async t => {
  const { bridge, calls, message } = fixture(t, { acceptUndatedLiveWeCom: true })
  await bridge.onOnline()
  await bridge.onMessage({ ...message, providerSenderId: 'unknown' })
  await bridge.onMessage({ ...message, providerConversationId: 'unrelated' })
  assert.equal(calls.filter(call => call.path?.endsWith('/events')).length, 0)

  await bridge.onMessage(message)
  assert.equal(calls[2].body.occurredAt, null)
  assert.equal(calls[2].body.conversationType, 'direct')
  assert.equal(calls[2].body.authorizationVersion, 5)
  assert.equal(calls[2].body.sourceWindowVerified, true)
  assert.ok(calls[3].path.endsWith('/consume'))
  assert.deepEqual(calls[4], { method: 'provider_reply', text: '已收到，原文已保存。' })
  assert.equal(calls[5].body.outcome, 'accepted')

  await bridge.onOffline()
  await bridge.onMessage(message)
  assert.equal(calls.filter(call => call.path?.endsWith('/events')).length, 1)
})

test('undated source cannot enter the standard WeCom path', async t => {
  const { bridge, calls, message } = fixture(t)
  await bridge.onOnline()
  await bridge.onMessage(message)
  assert.deepEqual(calls[1].body.capabilities, {})
  assert.equal(calls.filter(call => call.path?.endsWith('/events')).length, 0)
})

test('personal WeChat rejects undated and old messages and preserves the provider timestamp', async t => {
  const { bridge, calls, instant, message } = fixture(t, { channel: 'wechat' })
  await bridge.onOnline()
  await bridge.onMessage(message)
  await bridge.onMessage({ ...message, occurredAt: instant - 360_000 })
  assert.equal(calls.filter(call => call.path?.endsWith('/events')).length, 0)
  await bridge.onMessage({ ...message, occurredAt: instant - 125 })
  assert.equal(calls[2].body.occurredAt, new Date(instant - 125).toISOString())
})

test('a transient ingress failure prevents cursor advancement, while a reply failure follows persisted intake', async t => {
  const receiving = fixture(t, { channel: 'wechat', failingPath: '/events' })
  await receiving.bridge.onOnline()
  await assert.rejects(receiving.bridge.onMessage({ ...receiving.message, occurredAt: receiving.instant }), { status: 503 })
  assert.equal(receiving.calls.some(call => call.path?.endsWith('/consume')), false)

  const replying = fixture(t, { channel: 'wechat', failingPath: '/consume' })
  await replying.bridge.onOnline()
  await replying.bridge.onMessage({ ...replying.message, occurredAt: replying.instant })
  assert.equal(replying.calls.some(call => call.method === 'provider_reply'), false)
})

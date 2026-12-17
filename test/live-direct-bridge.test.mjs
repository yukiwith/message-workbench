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

test('same live subscription re-reports after authorization version changes and caches the confirmed version', async t => {
  const serverState = { authorizationVersion: 5, status: 'enabled', gatewayState: 'online' }
  const stateReports = []
  let stateReads = 0
  const client = {
    async request(method, path, body) {
      assert.ok(path.endsWith('/state'))
      if (method === 'GET') {
        stateReads += 1
        return { status: 200, data: {
          authorizationVersion: serverState.authorizationVersion,
          status: serverState.status,
        } }
      }
      assert.equal(method, 'PUT')
      stateReports.push(body)
      serverState.gatewayState = body.observedState
      // Model a successful report that advances the server authorization version.
      serverState.authorizationVersion = stateReports.length === 1
        ? serverState.authorizationVersion + 1 : body.authorizationVersion
      return { status: 200, data: {
        authorizationVersion: serverState.authorizationVersion,
        status: serverState.status,
      } }
    },
  }
  const bridge = createLiveDirectBridge({
    client,
    connectionId: 'synthetic-connection',
    channel: 'wecom',
    providerAccountId: 'synthetic-account',
    senderId: 'synthetic-owner',
    gatewayVersion: 'synthetic-gateway',
    pluginVersion: 'synthetic-plugin',
    acceptUndatedLiveWeCom: true,
    verifiedAt: '2026-12-17T06:00:00.000Z',
    now: () => Date.parse('2026-12-17T06:00:00.000Z'),
  })
  t.after(() => bridge.stop())

  async function waitForReads(expected, message) {
    const deadline = Date.now() + 5_000
    while (stateReads < expected && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.ok(stateReads >= expected, message)
    await new Promise(resolve => setTimeout(resolve, 25))
  }

  await bridge.onOnline()
  assert.deepEqual(stateReports.map(report => report.authorizationVersion), [5])

  await waitForReads(2, '在线桥接会周期性读取服务端授权版本')
  assert.equal(stateReports.length, 1, '缓存使用成功 PUT 返回的授权版本，不重复报告稳定状态')
  assert.equal(serverState.authorizationVersion, 6)

  // Simulate an administrator disabling the connection during this subscription.
  serverState.authorizationVersion = 7
  serverState.status = 'disabled'
  serverState.gatewayState = null

  await waitForReads(4, '授权版本提升后桥接重新读取并报告在线状态')
  assert.deepEqual(stateReports.map(report => [report.observedState, report.authorizationVersion]), [
    ['online', 5],
    ['online', 7],
  ])
  assert.equal(serverState.status, 'disabled', '在线状态报告不会自动启用连接')
  assert.equal(serverState.gatewayState, 'online')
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


test('one authenticated bridge authorizes isolated direct and group conversations with separate queue and rate limits', async t => {
  let instant = Date.parse('2026-12-17T06:00:00.000Z')
  let authorizationVersion = 7
  const stateReports = []
  const signedEvents = []
  const replyContexts = new Map()
  const consumedContexts = []
  const replies = []
  let releaseHeldGroup
  let startHeldGroup
  const heldGroupStarted = new Promise(resolve => { startHeldGroup = resolve })

  const client = {
    async request(method, path, body) {
      if (path.endsWith('/state')) {
        if (method === 'GET') return { status: 200, data: { authorizationVersion, status: 'enabled' } }
        stateReports.push(body)
        return { status: 200, data: { authorizationVersion: body.authorizationVersion, status: 'enabled' } }
      }
      if (method === 'POST' && path.endsWith('/events')) {
        signedEvents.push(body)
        const deliveryId = 'delivery-' + body.providerMessageId
        replyContexts.set(deliveryId, body.replyContextRef)
        if (body.providerMessageId === 'group-held') {
          startHeldGroup()
          await new Promise(resolve => { releaseHeldGroup = resolve })
        }
        return { status: 201, data: { deliveryId, disposition: 'stored', duplicate: false } }
      }
      if (method === 'POST' && path.endsWith('/consume')) {
        const deliveryId = /\/deliveries\/([^/]+)\/consume$/u.exec(path)?.[1]
        const replyContextRef = replyContexts.get(deliveryId)
        consumedContexts.push({ deliveryId, replyContextRef })
        return { status: 200, data: {
          attemptId: body.attemptId, replyContextRef, text: '已收到，原文已保存。',
          expiresAt: new Date(instant + 5_000).toISOString(),
        } }
      }
      if (method === 'PUT' && path.endsWith('/receipt')) {
        return { status: 200, data: { state: body.outcome } }
      }
    },
  }

  const bridge = createLiveDirectBridge({
    client,
    connectionId: 'connection',
    channel: 'wecom',
    providerAccountId: 'account',
    senderId: 'owner',
    gatewayVersion: 'Gateway',
    pluginVersion: 'Provider',
    groups: [{
      providerConversationId: 'group-room',
      displayName: '合成授权群',
      verifiedAt: '2026-12-17T03:05:00Z',
      allowedSenderIds: ['owner'],
      undatedProbe: {
        startsAt: '2026-12-17T05:59:00Z',
        expiresAt: '2026-12-17T06:01:00Z',
        texts: ['合成群文本', '群消息暂挂', '今天待办'],
      },
    }],
    verifiedAt: '2026-12-17T03:05:00Z',
    record: () => {},
    now: () => instant,
  })
  t.after(async () => {
    releaseHeldGroup?.()
    await bridge.stop()
  })

  function message(id, options = {}) {
    const type = options.type ?? 'direct'
    const receivedAt = options.receivedAt ?? instant
    const occurredAt = Object.hasOwn(options, 'occurredAt')
      ? options.occurredAt
      : type === 'group' ? null : receivedAt
    const requestId = options.requestId ?? id
    return {
      providerSenderId: options.sender ?? 'owner',
      providerConversationId: options.conversation ?? (type === 'group' ? 'group-room' : 'owner'),
      providerMessageId: id,
      conversationType: type,
      mentionsBot: options.mentionsBot ?? type === 'group',
      occurredAt,
      receivedAt,
      text: options.text ?? (type === 'group' ? '合成群文本' : '合成私聊文本'),
      async reply(replyText) { replies.push({ requestId, replyText }) },
    }
  }

  await bridge.onOnline()
  const onlineReport = stateReports.find(report => report.observedState === 'online')
  assert.equal(onlineReport.authorizationVersion, 7)
  assert.equal(onlineReport.capabilities.group, 'available')
  assert.deepEqual(onlineReport.conversations.map(({ providerConversationId, type }) => [
    providerConversationId, type,
  ]), [['owner', 'direct'], ['group-room', 'group']])
  assert.deepEqual(onlineReport.senders.map(({ providerSenderId }) => providerSenderId), ['owner'])

  for (const invalid of [
    message('direct-undated', { occurredAt: null }),
    message('group-wrong-sender', { type: 'group', sender: 'other' }),
    message('group-wrong-chat', { type: 'group', conversation: 'unlisted-room' }),
    message('group-no-mention', { type: 'group', mentionsBot: false }),
    message('group-undated-not-probe', { type: 'group', text: '普通群业务文本' }),
    message('group-before-subscription', { type: 'group', occurredAt: instant - 2000 }),
  ]) {
    await bridge.onMessage(invalid)
  }
  assert.equal(signedEvents.length, 0)

  const firstGroup = bridge.onMessage(message('group-held', {
    type: 'group', text: '群消息暂挂', requestId: 'group-original-frame',
  }))
  await heldGroupStarted
  const queuedGroups = Array.from({ length: 7 }, (_, index) => bridge.onMessage(
    message('group-queued-' + (index + 1), { type: 'group' }),
  ))
  await bridge.onMessage(message('group-over-queue-limit', { type: 'group' }))
  await bridge.onMessage(message('direct-during-group-hold', {
    requestId: 'direct-original-frame',
  }))
  assert.deepEqual(replies, [{
    requestId: 'direct-original-frame',
    replyText: '已收到，原文已保存。',
  }], 'direct processing must continue while a group request is held')

  releaseHeldGroup()
  await Promise.all([firstGroup, ...queuedGroups])
  assert.equal(signedEvents.filter(event => event.conversationType === 'group').length, 8)
  assert.equal(signedEvents.filter(event => event.conversationType === 'direct').length, 1)
  assert.ok(signedEvents.every(event => event.authorizationVersion === 7
    && event.sourceWindowVerified && event.providerAccountId === 'account'))
  const heldEvent = signedEvents.find(event => event.providerMessageId === 'group-held')
  const directEvent = signedEvents.find(event => event.providerMessageId === 'direct-during-group-hold')
  assert.deepEqual([heldEvent.providerConversationId, heldEvent.providerSenderId,
    heldEvent.conversationType, heldEvent.mentionsBot, heldEvent.occurredAt],
  ['group-room', 'owner', 'group', true, null])
  assert.deepEqual([directEvent.providerConversationId, directEvent.providerSenderId,
    directEvent.conversationType, directEvent.mentionsBot],
  ['owner', 'owner', 'direct', false])
  assert.notEqual(heldEvent.replyContextRef, directEvent.replyContextRef)
  assert.deepEqual(replies.slice(0, 2).map(reply => reply.requestId),
    ['direct-original-frame', 'group-original-frame'])
  assert.ok(consumedContexts.every(context => context.replyContextRef === replyContexts.get(context.deliveryId)))

  for (let index = 0; index < 15; index += 1) {
    await bridge.onMessage(message('group-query-' + (index + 1), { type: 'group', text: '今天待办' }))
  }
  const countAtQueryLimit = signedEvents.filter(event => event.conversationType === 'group').length
  await bridge.onMessage(message('group-query-over-limit', { type: 'group', text: '今天待办' }))
  assert.equal(signedEvents.filter(event => event.conversationType === 'group').length, countAtQueryLimit)

  for (let index = 0; index < 37; index += 1) {
    await bridge.onMessage(message('group-rate-' + (index + 1), { type: 'group' }))
  }
  assert.equal(signedEvents.filter(event => event.conversationType === 'group').length, 60)
  await bridge.onMessage(message('group-event-over-limit', { type: 'group' }))
  assert.equal(signedEvents.filter(event => event.conversationType === 'group').length, 60)

  await bridge.onMessage(message('direct-query-after-group-limits', {
    text: '今天待办', requestId: 'direct-query-frame',
  }))
  assert.ok(signedEvents.some(event => event.conversationType === 'direct'
    && event.providerMessageId === 'direct-query-after-group-limits'
    && event.authorizationVersion === 7))
  assert.ok(replies.some(reply => reply.requestId === 'direct-query-frame'))

  await bridge.onOffline()
  const signedBeforeReconnect = signedEvents.length
  await bridge.onMessage(message('message-while-offline'))
  instant += 1_000
  authorizationVersion = 8
  await bridge.onOnline()
  await bridge.onMessage(message('old-subscription-message', {
    receivedAt: instant - 500, occurredAt: instant - 500,
  }))
  assert.equal(signedEvents.length, signedBeforeReconnect)

  await bridge.onMessage(message('direct-after-reconnect'))
  assert.equal(signedEvents.at(-1).authorizationVersion, 8)
  assert.equal(signedEvents.at(-1).providerMessageId, 'direct-after-reconnect')
  assert.ok(stateReports.some(report => report.observedState === 'online' && report.authorizationVersion === 8))
})

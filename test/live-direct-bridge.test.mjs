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

function authorizationEpochFixture(t, {
  channel = 'wecom', initialStatus = 'disabled', initialAuthorizationVersion = 5, onEvent, groups = [],
} = {}) {
  const instant = Date.parse('2026-12-17T06:00:00.000Z')
  const clock = { value: instant }
  const serverState = {
    authorizationVersion: initialAuthorizationVersion,
    status: initialStatus,
    intakeAuthorizedAt: initialStatus === 'enabled' ? new Date(instant - 1_000).toISOString() : null,
  }
  const calls = []
  const events = []
  let replyContextRef = null
  const client = {
    async request(method, path, body) {
      calls.push({ method, path, body: body === undefined ? undefined : structuredClone(body) })
      if (path.endsWith('/state') && method === 'GET') return { status: 200, data: { ...serverState } }
      if (path.endsWith('/state') && method === 'PUT') {
        return { status: 200, data: { ...serverState } }
      }
      if (path.endsWith('/events')) {
        events.push(structuredClone(body))
        const outcome = onEvent?.(body, events.length)
        if (outcome instanceof Error) throw outcome
        replyContextRef = body.replyContextRef
        return { status: 201, data: { deliveryId: `delivery-${body.providerMessageId}`, disposition: 'stored', duplicate: false } }
      }
      if (path.endsWith('/consume')) {
        return { status: 200, data: {
          attemptId: body.attemptId,
          replyContextRef,
          text: '已收到，原文已保存。',
          expiresAt: new Date(clock.value + 5_000).toISOString(),
        } }
      }
      if (path.endsWith('/receipt')) return { status: 200, data: { state: body.outcome } }
      throw new Error(`Unexpected bridge request ${method} ${path}`)
    },
  }
  const bridge = createLiveDirectBridge({
    client,
    connectionId: 'epoch-connection',
    channel,
    providerAccountId: 'epoch-account',
    senderId: 'epoch-owner',
    gatewayVersion: 'epoch-gateway',
    pluginVersion: 'epoch-plugin',
    acceptUndatedLiveWeCom: channel === 'wecom',
    groups,
    verifiedAt: new Date(instant).toISOString(),
    now: () => clock.value,
  })
  t.after(() => bridge.stop())

  return {
    bridge,
    calls,
    events,
    instant,
    clock,
    serverState,
    message(options = {}) {
      const receivedAt = options.receivedAt ?? clock.value
      return {
        providerSenderId: 'epoch-owner',
        providerConversationId: 'epoch-owner',
        providerMessageId: options.providerMessageId ?? 'epoch-message',
        occurredAt: Object.hasOwn(options, 'occurredAt') ? options.occurredAt : receivedAt,
        receivedAt,
        text: options.text ?? '重启授权后的获准合成消息',
        async reply(text) { calls.push({ method: 'provider_reply', text }) },
      }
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

test('undated and future sources cannot enter the standard WeCom path', async t => {
  const { bridge, calls, instant, message } = fixture(t)
  await bridge.onOnline()
  await bridge.onMessage(message)
  await bridge.onMessage({ ...message, occurredAt: instant + 1 })
  assert.deepEqual(calls[1].body.capabilities, {})
  assert.equal(calls.filter(call => call.path?.endsWith('/events')).length, 0)
})

test('an immediate post-enable callback refreshes its WeCom authorization epoch and receives an accepted reply', async t => {
  const { bridge, calls, events, instant, clock, serverState, message } = authorizationEpochFixture(t)
  await bridge.onOnline()
  assert.equal(calls.filter(call => call.method === 'GET' && call.path.endsWith('/state')).length, 1)

  clock.value = instant + 50
  serverState.authorizationVersion = 6
  serverState.status = 'enabled'
  serverState.intakeAuthorizedAt = new Date(instant + 25).toISOString()
  await bridge.onMessage(message({ providerMessageId: 'immediate-after-enable', occurredAt: instant + 50 }))

  assert.equal(calls.filter(call => call.method === 'GET' && call.path.endsWith('/state')).length, 2,
    'missing or disabled cache makes one signed authoritative state read')
  assert.equal(events.length, 1)
  assert.deepEqual([events[0].authorizationVersion, events[0].providerMessageId,
    events[0].occurredAt, events[0].sourceWindowVerified], [6, 'immediate-after-enable',
    new Date(instant + 50).toISOString(), true])
  assert.equal(calls.filter(call => call.method === 'provider_reply').length, 1)
  assert.deepEqual(calls.findLast(call => call.path?.endsWith('/receipt'))?.body?.outcome, 'accepted')
})

test('a callback received before the new WeCom authorization boundary is not retagged or replayed', async t => {
  const { bridge, calls, events, instant, clock, serverState, message } = authorizationEpochFixture(t)
  await bridge.onOnline()
  clock.value = instant + 1_000
  serverState.authorizationVersion = 6
  serverState.status = 'enabled'
  serverState.intakeAuthorizedAt = new Date(instant + 500).toISOString()

  await bridge.onMessage(message({ providerMessageId: 'before-enable', receivedAt: instant + 250,
    occurredAt: instant + 200 }))
  assert.equal(events.length, 0)
  assert.equal(calls.filter(call => call.method === 'GET' && call.path.endsWith('/state')).length, 2,
    'the eligible fresh frame triggers one authoritative read before its timestamp is rejected')

  clock.value = instant + 10_000
  await bridge.onMessage(message({ providerMessageId: 'stale-replay', receivedAt: instant,
    occurredAt: instant }))
  assert.equal(events.length, 0)
  assert.equal(calls.filter(call => call.method === 'GET' && call.path.endsWith('/state')).length, 2,
    'a stale replay is rejected before another authoritative read')
})

test('a WeCom authorization fallback cannot accept a callback after its authenticated subscription ends', async t => {
  const instant = Date.parse('2026-12-17T06:00:00.000Z')
  const calls = []
  let stateReads = 0
  let releaseStateRead
  let startStateRead
  const stateReadStarted = new Promise(resolve => { startStateRead = resolve })
  const heldStateRead = new Promise(resolve => { releaseStateRead = resolve })
  const serverState = { authorizationVersion: 5, status: 'disabled', intakeAuthorizedAt: null }
  let bridge
  const client = {
    async request(method, path, body) {
      calls.push({ method, path, body })
      if (path.endsWith('/state') && method === 'GET') {
        stateReads += 1
        if (stateReads === 2) {
          startStateRead()
          await heldStateRead
        }
        return { status: 200, data: { ...serverState } }
      }
      if (path.endsWith('/state') && method === 'PUT') return { status: 200, data: { ...serverState } }
      if (path.endsWith('/events')) return { status: 201, data: { deliveryId: 'unexpected-event', duplicate: false } }
      throw new Error(`Unexpected bridge request ${method} ${path}`)
    },
  }
  bridge = createLiveDirectBridge({
    client, connectionId: 'subscription-connection', channel: 'wecom', providerAccountId: 'subscription-account',
    senderId: 'subscription-owner', gatewayVersion: 'subscription-gateway', pluginVersion: 'subscription-plugin',
    acceptUndatedLiveWeCom: true, verifiedAt: new Date(instant).toISOString(), now: () => instant,
  })
  t.after(() => bridge.stop())

  await bridge.onOnline()
  serverState.authorizationVersion = 6
  serverState.status = 'enabled'
  serverState.intakeAuthorizedAt = new Date(instant).toISOString()
  const incoming = bridge.onMessage({
    providerSenderId: 'subscription-owner', providerConversationId: 'subscription-owner',
    providerMessageId: 'subscription-ended-during-refresh', occurredAt: instant, receivedAt: instant,
    text: '授权边界竞态合成消息',
  })
  await stateReadStarted
  const offline = bridge.onOffline()
  releaseStateRead()
  await incoming
  await offline

  assert.equal(stateReads >= 2, true)
  assert.equal(calls.some(call => call.path.endsWith('/events')), false,
    'an authenticated session change during the signed read invalidates the callback')
})

test('a cached WeCom epoch retries one 409 only after a fresh authorized epoch and preserves the frame context', async t => {
  let authorizationChanged = false
  const { bridge, calls, events, instant, clock, serverState, message } = authorizationEpochFixture(t, {
    initialStatus: 'enabled',
    groups: [{
      providerConversationId: 'epoch-group',
      displayName: '合成授权群',
      verifiedAt: '2026-12-17T06:00:00.000Z',
      allowedSenderIds: ['epoch-owner'],
    }],
    onEvent(_body, sequence) {
      if (sequence !== 1) return
      authorizationChanged = true
      serverState.authorizationVersion = 6
      serverState.intakeAuthorizedAt = new Date(instant + 100).toISOString()
      clock.value = instant + 2_000
      throw Object.assign(new Error('authorization changed'), { status: 409 })
    },
  })
  await bridge.onOnline()
  clock.value = instant + 2_000
  await bridge.onMessage(message({ providerMessageId: 'authorization-race', receivedAt: instant + 150,
    occurredAt: instant + 125 }))

  assert.equal(authorizationChanged, true)
  assert.equal(events.length, 2)
  const first = events[0]
  const retried = events[1]
  assert.equal(first.authorizationVersion, 5)
  assert.equal(retried.authorizationVersion, 6)
  assert.deepEqual({ ...retried, authorizationVersion: first.authorizationVersion }, first,
    'retry keeps the source ID, provider timestamp, reply context and expiration unchanged')
  assert.equal(calls.filter(call => call.method === 'GET' && call.path.endsWith('/state')).length, 2,
    'a cached epoch conflict permits only one authoritative read')
  assert.equal(calls.filter(call => call.method === 'provider_reply').length, 1)
  assert.equal(calls.findLast(call => call.path?.endsWith('/receipt'))?.body?.outcome, 'accepted')

  for (let index = 0; index < 59; index += 1) {
    await bridge.onMessage(message({ providerMessageId: `quota-${index + 1}` }))
  }
  const eventCountAtLimit = events.length
  await bridge.onMessage(message({ providerMessageId: 'quota-over-limit' }))
  assert.equal(eventCountAtLimit, 61, 'the rejected first 409 attempt and exactly 60 admitted direct frames were attempted')
  assert.equal(events.length, eventCountAtLimit, 'authorization refresh does not reserve the quota twice')
})

test('a cached WeCom epoch never retries a pre-enable frame after a 409', async t => {
  const { bridge, calls, events, instant, clock, serverState, message } = authorizationEpochFixture(t, {
    initialStatus: 'enabled',
    onEvent(_body, sequence) {
      if (sequence !== 1) return
      serverState.authorizationVersion = 6
      serverState.intakeAuthorizedAt = new Date(instant + 500).toISOString()
      clock.value = instant + 1_000
      throw Object.assign(new Error('authorization changed'), { status: 409 })
    },
  })
  await bridge.onOnline()
  clock.value = instant + 1_000
  await bridge.onMessage(message({ providerMessageId: 'before-enable-after-409', receivedAt: instant + 250,
    occurredAt: instant + 200 }))

  assert.equal(events.length, 1)
  assert.equal(events[0].authorizationVersion, 5)
  assert.equal(calls.filter(call => call.method === 'GET' && call.path.endsWith('/state')).length, 2)
  assert.equal(calls.filter(call => call.method === 'provider_reply').length, 0)
})

test('WeCom ingress errors other than 409 keep their original no-retry behavior', async t => {
  for (const status of [422, 503]) {
    const { bridge, calls, events, instant, message } = authorizationEpochFixture(t, {
      initialStatus: 'enabled',
      onEvent() { throw Object.assign(new Error('request failed'), { status }) },
    })
    await bridge.onOnline()
    const callback = message({ providerMessageId: `unretried-${status}`, receivedAt: instant,
      occurredAt: instant })
    if (status === 503) await assert.rejects(bridge.onMessage(callback), { status: 503 })
    else await bridge.onMessage(callback)
    assert.equal(events.length, 1)
    assert.equal(calls.filter(call => call.method === 'GET' && call.path.endsWith('/state')).length, 1)
  }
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

test('a pending WeCom revocation survives an offline restart and waits for credential cleanup', async t => {
  let instant = Date.parse('2026-12-17T06:00:00.000Z')
  let cleanupAttempts = 0
  const stateReports = []
  const client = {
    async request(method, path, body) {
      assert.ok(path.endsWith('/state'))
      if (method === 'GET') return { status: 200, data: { authorizationVersion: 8, status: 'revoking' } }
      stateReports.push(body)
      return { status: 200, data: { authorizationVersion: 8, status: 'revoked' } }
    },
  }
  const bridge = createLiveDirectBridge({
    client, channel: 'wecom', connectionId: 'fixture-connection', providerAccountId: 'fixture-bot',
    senderId: 'fixture-sender', gatewayVersion: 'fixture-gateway', pluginVersion: 'fixture-plugin', now: () => instant,
    async revokeProvider({ clearCredentials }) {
      assert.equal(clearCredentials, true)
      cleanupAttempts++
      if (cleanupAttempts === 1) throw new Error('temporary credential cleanup failure')
    },
  })
  t.after(() => bridge.stop())

  await bridge.onOffline()
  await bridge.onOnline()
  assert.deepEqual(stateReports, [])
  assert.equal(cleanupAttempts, 1)

  instant += 10_000
  await bridge.onOffline()
  assert.equal(cleanupAttempts, 2)
  assert.deepEqual(stateReports, [{
    authorizationVersion: 8, providerAccountId: 'fixture-bot', gatewayVersion: 'fixture-gateway',
    pluginVersion: 'fixture-plugin', observedState: 'revocation_confirmed', capabilities: {},
  }])
})

test('a retained WeCom configuration skips credential cleanup but still confirms revocation', async t => {
  const stateReports = []
  const revocationCalls = []
  let status = 'revoking'
  const client = {
    async request(method, path, body) {
      assert.ok(path.endsWith('/state'))
      if (method === 'GET') {
        return { status: 200, data: {
          authorizationVersion: 9,
          status,
          retainLocalConfiguration: true,
        } }
      }
      stateReports.push(body)
      status = 'revoked'
      return { status: 200, data: { authorizationVersion: 9, status } }
    },
  }
  const bridge = createLiveDirectBridge({
    client, channel: 'wecom', connectionId: 'retained-connection', providerAccountId: 'retained-bot',
    senderId: 'retained-sender', gatewayVersion: 'test-gateway', pluginVersion: 'test-plugin',
    async revokeProvider(options) { revocationCalls.push(options) },
  })
  t.after(() => bridge.stop())

  await bridge.onOffline()

  assert.deepEqual(revocationCalls, [{ clearCredentials: false }])
  assert.deepEqual(stateReports, [{
    authorizationVersion: 9,
    providerAccountId: 'retained-bot',
    gatewayVersion: 'test-gateway',
    pluginVersion: 'test-plugin',
    observedState: 'revocation_confirmed',
    capabilities: {},
  }])
})

test('an already confirmed WeCom revocation never clears retained local credentials', async t => {
  const revocationCalls = []
  const stateReports = []
  const client = {
    async request(method, path) {
      assert.ok(path.endsWith('/state'))
      if (method === 'GET') {
        return { status: 200, data: {
          authorizationVersion: 10,
          status: 'revoked',
          retainLocalConfiguration: true,
        } }
      }
      stateReports.push(method)
      return { status: 200, data: { authorizationVersion: 10, status: 'revoked' } }
    },
  }
  const bridge = createLiveDirectBridge({
    client, channel: 'wecom', connectionId: 'confirmed-connection', providerAccountId: 'confirmed-bot',
    senderId: 'confirmed-sender', gatewayVersion: 'test-gateway', pluginVersion: 'test-plugin',
    async revokeProvider(options) { revocationCalls.push(options) },
  })
  t.after(() => bridge.stop())

  await bridge.onOffline()

  assert.deepEqual(revocationCalls, [{ clearCredentials: false }])
  assert.deepEqual(stateReports, [])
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

test('personal WeChat refreshes authorization for the first new message without replaying pre-enable text', async t => {
  const { bridge, calls, events, instant, clock, serverState, message } = authorizationEpochFixture(t, { channel: 'wechat' })
  await bridge.onOnline()
  clock.value = instant + 2_000
  Object.assign(serverState, { status: 'enabled', authorizationVersion: 6,
    intakeAuthorizedAt: new Date(instant + 1_000).toISOString() })

  await bridge.onMessage(message({ providerMessageId: 'older', occurredAt: instant + 999 }))
  await bridge.onMessage(message({ providerMessageId: 'fresh', occurredAt: instant + 1_000 }))

  assert.deepEqual(events.map(event => [event.providerMessageId, event.authorizationVersion, event.occurredAt]), [
    ['fresh', 6, serverState.intakeAuthorizedAt],
  ])
  assert.equal(calls.filter(call => call.path?.endsWith('/receipt') && call.body.outcome === 'accepted').length, 1)
})

test('personal WeChat keeps the platform timestamp with bounded clock skew inside the current authorization', async t => {
  const { bridge, calls, events, instant, clock, serverState, message } = authorizationEpochFixture(t, {
    channel: 'wechat', initialStatus: 'enabled',
  })
  await bridge.onOnline()
  clock.value = instant + 100
  Object.assign(serverState, { authorizationVersion: 6, intakeAuthorizedAt: new Date(clock.value).toISOString() })
  await bridge.onMessage(message({ providerMessageId: 'may-precede-enable', occurredAt: clock.value + 4_200 }))

  await bridge.onMessage(message({ providerMessageId: 'outside-clock-skew', occurredAt: clock.value + 5_001 }))
  const occurredAt = clock.value + 5_000
  await bridge.onMessage(message({ providerMessageId: 'within-clock-skew', occurredAt }))

  assert.deepEqual(events.map(event => [event.providerMessageId, event.authorizationVersion, event.occurredAt,
    event.replyContextExpiresAt]), [
    ['within-clock-skew', 6, new Date(occurredAt).toISOString(), new Date(clock.value + 10_000).toISOString()],
  ])
  assert.equal(calls.filter(call => call.method === 'provider_reply').length, 1)
})

test('a transient ingress failure prevents cursor advancement, while a reply failure follows persisted intake', async t => {
  const checking = fixture(t, { channel: 'wechat', failingPath: '/state' })
  await checking.bridge.onOnline()
  await assert.rejects(checking.bridge.onMessage({ ...checking.message, occurredAt: checking.instant }), { status: 503 })
  assert.equal(checking.calls.some(call => call.path?.endsWith('/events')), false)

  const receiving = fixture(t, { channel: 'wechat', failingPath: '/events' })
  await receiving.bridge.onOnline()
  await assert.rejects(receiving.bridge.onMessage({ ...receiving.message, occurredAt: receiving.instant }), { status: 503 })
  assert.equal(receiving.calls.some(call => call.path?.endsWith('/consume')), false)

  const replying = fixture(t, { channel: 'wechat', failingPath: '/consume' })
  await replying.bridge.onOnline()
  await replying.bridge.onMessage({ ...replying.message, occurredAt: replying.instant })
  assert.equal(replying.calls.some(call => call.method === 'provider_reply'), false)
})

test('personal WeChat never uses a permit after the reply context reaches ten seconds', async t => {
  for (const [elapsed, outcome] of [[9_999, 'accepted'], [10_000, 'not_sent']]) {
    const runtime = authorizationEpochFixture(t, { channel: 'wechat', initialStatus: 'enabled',
      onEvent() { runtime.clock.value += elapsed } })
    await runtime.bridge.onOnline()
    await runtime.bridge.onMessage(runtime.message())
    const receipt = runtime.calls.find(call => call.path?.endsWith('/receipt'))
    assert.equal(receipt.body.outcome, outcome)
    assert.equal(runtime.calls.some(call => call.method === 'provider_reply'), outcome === 'accepted')
  }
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

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createChallengeProofHandler, createWeComModeController, selectWeComRuntimeMode } from '../scripts/live-wecom-binding.mjs'
import { startWeComTransport } from '../server/bridge/wecom-transport.mjs'

const connectionId = 'wecom-connection-1'
const providerAccountId = 'bot-123'
const senderId = 'sender-456'
const challengeCode = 'WB-AbCdEf123456'

test('binding phase selects challenge and authorized modes without breaking existing disabled targets', () => {
  const target = { id: connectionId, status: 'binding_pending' }
  assert.equal(selectWeComRuntimeMode(target, { phase: 'awaiting_bridge' }), 'challenge')
  assert.equal(selectWeComRuntimeMode({ ...target, status: 'disabled' }, { phase: 'ready' }), 'challenge')
  assert.equal(selectWeComRuntimeMode({ ...target, status: 'enabled' }, { phase: 'authorized' }), 'authorized')
  assert.equal(selectWeComRuntimeMode({ ...target, status: 'disabled' }, null), 'authorized')
  assert.equal(selectWeComRuntimeMode({ ...target, status: 'disabled', hasEnrollment: true }, null), null)
  assert.equal(selectWeComRuntimeMode(target, null), null)
  assert.equal(selectWeComRuntimeMode({ ...target, status: 'revoking' }, { phase: 'ready' }), null)
})

function directMessage(overrides = {}) {
  return {
    conversationType: 'direct',
    providerSenderId: senderId,
    providerConversationId: senderId,
    providerMessageId: 'message-789',
    receivedAt: 1_800_000_000_000,
    text: challengeCode,
    ...overrides,
  }
}

class FakeWSClient extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.replyCalls = []
  }

  connect() {}

  disconnect() {
    this.emit('disconnected', 'closed')
  }

  replyStream() {
    this.replyCalls.push('unexpected')
    throw new Error('challenge transport must never reply')
  }
}

function challengeFrame(content, overrides = {}) {
  return {
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'request-123' },
    body: {
      aibotid: providerAccountId,
      chattype: 'single',
      msgtype: 'text',
      msgid: 'message-789',
      from: { userid: senderId },
      chatid: senderId,
      text: { content },
      ...overrides,
    },
  }
}

test('binding transport proves only a complete current private challenge and never forwards ordinary messages', async () => {
  const requests = []
  let current = true
  const client = { async request(method, path, body) {
    requests.push({ method, path, body })
    if (method === 'GET') return { data: {
      phase: 'awaiting_challenge', authorizationVersion: 3,
      challenge: { code: challengeCode, expiresAt: new Date(1_800_000_000_100).toISOString() },
    } }
    return { data: { phase: 'ready' } }
  } }
  const handle = createChallengeProofHandler({ client, connectionId, providerAccountId,
    isCurrent: () => current, now: () => 1_800_000_000_000 })

  assert.equal(await handle(directMessage({ text: '请回复这条业务消息' })), false)
  assert.equal(requests.length, 0)
  assert.equal(await handle(directMessage({ providerConversationId: 'group-1' })), false)
  assert.equal(requests.length, 0)
  assert.equal(await handle(directMessage({ text: 'WB-not-the-current-code' })), false)
  assert.equal(requests.filter(request => request.method === 'POST').length, 0)

  assert.equal(await handle(directMessage()), true)
  const proof = requests.find(request => request.method === 'POST')
  assert.deepEqual(proof, {
    method: 'POST',
    path: `/bridge/v1/connections/${connectionId}/wecom-binding/proof`,
    body: {
      authorizationVersion: 3,
      providerAccountId,
      providerSenderId: senderId,
      providerConversationId: senderId,
      providerMessageId: 'message-789',
      challengeCode,
    },
  })

  current = false
  assert.equal(await handle(directMessage()), false)
  assert.equal(requests.filter(request => request.method === 'POST').length, 1)
})

test('the SDK must authenticate the scoped Bot before only the current challenge reaches proof', async () => {
  const requests = []
  let sdk
  const client = { async request(method, path, body) {
    requests.push({ method, path, body })
    if (method === 'GET') return { data: {
      phase: 'awaiting_challenge', authorizationVersion: 3,
      challenge: { code: challengeCode, expiresAt: new Date(Date.now() + 10_000).toISOString() },
    } }
    return { data: { phase: 'ready' } }
  } }
  const handler = createChallengeProofHandler({ client, connectionId, providerAccountId })
  const transport = startWeComTransport({
    WSClient: class extends FakeWSClient {
      constructor(options) { super(options); sdk = this }
    },
    botId: providerAccountId,
    secret: 'local-approved-secret',
    groups: [],
    onMessage: handler,
  })

  sdk.emit('message.text', challengeFrame(challengeCode))
  assert.equal(requests.length, 0)
  sdk.emit('authenticated')
  sdk.emit('message.text', challengeFrame('业务消息'))
  sdk.emit('message.text', challengeFrame(challengeCode, { aibotid: 'other-bot' }))
  assert.equal(requests.length, 0)
  sdk.emit('message.text', challengeFrame(challengeCode))
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(requests.map(request => request.method), ['GET', 'POST'])
  assert.equal(requests[1].body.challengeCode, challengeCode)
  assert.equal(sdk.replyCalls.length, 0)
  assert.equal(transport.stop(), true)
})

test('the same target closes challenge transport before switching to its authorized bridge', async () => {
  const order = []
  const controller = createWeComModeController({
    startChallenge: async () => {
      order.push('start-challenge')
      return { providerAccountId: 'approved-bot', stop: () => { order.push('stop-challenge'); return true } }
    },
    startAuthorized: async () => {
      order.push('start-authorized')
      return { providerAccountId: 'approved-bot', stop: () => { order.push('stop-authorized'); return true } }
    },
  })

  await controller.reconcile({ targetId: connectionId, mode: 'challenge', identity: 'auth-v3' })
  assert.equal(controller.isCurrent(connectionId, 'challenge', 'auth-v3'), true)
  assert.deepEqual(controller.current, {
    targetId: connectionId, mode: 'challenge', identity: 'auth-v3', providerAccountId: 'approved-bot',
  })
  await controller.reconcile({ targetId: connectionId, mode: 'authorized', identity: 'auth-v3' })
  assert.deepEqual(order, ['start-challenge', 'stop-challenge', 'start-authorized'])
  assert.equal(controller.isCurrent(connectionId, 'authorized', 'auth-v3'), true)
  assert.equal(controller.current.providerAccountId, 'approved-bot')
  assert.equal(await controller.reconcile({ targetId: 'old-wecom-target', mode: null }), false)
  assert.equal(controller.isCurrent(connectionId, 'authorized', 'auth-v3'), true)
  await controller.stop()
  assert.equal(order.at(-1), 'stop-authorized')
})

test('the fake runner keeps enrollment heartbeats through proof-ready disabled and switches only after authorization', async () => {
  const starts = []
  let challengeHeartbeats = 0
  const controller = createWeComModeController({
    startChallenge: async () => {
      starts.push('challenge')
      return { heartbeat() { challengeHeartbeats++ }, stop: () => true }
    },
    startAuthorized: async () => {
      starts.push('authorized')
      return { stop: () => true }
    },
  })
  const run = (target, binding, identity) => controller.reconcile({ targetId: target.id,
    mode: selectWeComRuntimeMode(target, binding), identity })

  const target = { id: connectionId, status: 'binding_pending', hasEnrollment: true }
  const challengeHandle = await run(target, { phase: 'awaiting_bridge' }, 'auth-v3')
  assert.equal(controller.current.mode, 'challenge')
  const readyHandle = await run({ ...target, status: 'disabled' }, { phase: 'ready' }, 'auth-v3')
  assert.strictEqual(readyHandle, challengeHandle)
  challengeHandle.heartbeat()
  assert.equal(challengeHeartbeats, 1)
  assert.deepEqual(starts, ['challenge'])

  const authorizedHandle = await run({ ...target, status: 'enabled' }, { phase: 'authorized' }, 'credentials-v1')
  assert.notStrictEqual(authorizedHandle, challengeHandle)
  assert.equal(controller.current.mode, 'authorized')
  const disabledHandle = await run({ ...target, status: 'disabled' }, { phase: 'authorized' }, 'credentials-v1')
  assert.strictEqual(disabledHandle, authorizedHandle)
  assert.equal(selectWeComRuntimeMode({ id: 'legacy-disabled', status: 'disabled', hasEnrollment: false }, null), 'authorized')
  assert.deepEqual(starts, ['challenge', 'authorized'])
  await controller.stop()
})

test('a failed WeCom start is contained and leaves the personal transport running', async () => {
  let personalStops = 0
  let failures = 0
  const personalTransport = { stop() { personalStops++ } }
  const controller = createWeComModeController({
    startChallenge: async () => { throw new Error('simulated authentication failure') },
    startAuthorized: async () => ({ stop: () => true }),
    onError: () => { failures++ },
  })

  const result = await controller.reconcile({ targetId: connectionId, mode: 'challenge', identity: 'bad-credentials' })
  assert.equal(result, null)
  assert.equal(controller.current, null)
  assert.equal(failures, 1)
  assert.equal(personalStops, 0)
  assert.equal(typeof personalTransport.stop, 'function')
})

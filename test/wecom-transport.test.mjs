import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { startWeComTransport } from '../server/bridge/wecom-transport.mjs'

class FakeWSClient extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.disconnectCalls = 0
    this.replyCalls = []
    this.replyAcknowledgement = { errcode: 0 }
  }

  connect() {}

  disconnect() {
    this.disconnectCalls += 1
    this.emit('disconnected', 'closed')
  }

  async replyStream(frame, streamId, content, finish) {
    this.replyCalls.push({ frame, streamId, content, finish })
    return this.replyAcknowledgement
  }
}

function createFrame(overrides = {}) {
  return {
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'request-123' },
    body: {
      aibotid: 'bot-123',
      chattype: 'single',
      msgtype: 'text',
      msgid: 'message-123',
      from: { userid: 'sender-123' },
      chatid: 'sender-123',
      create_time: 1_765_800_000,
      response_url: 'https://private.invalid/reply',
      text: { content: '测试正文' },
      quote: { msgtype: 'text', text: { content: '引用正文' } },
      ...overrides,
    },
  }
}

test('只有认证后的指定单聊文本进入回调，回复使用原帧并检查 SDK 回执', async () => {
  const messages = []
  const connected = []
  const online = []
  const offline = []
  const errors = []
  const logs = []
  let clientRef
  const transport = startWeComTransport({
    WSClient: class extends FakeWSClient {
      constructor(options) {
        super(options)
        clientRef = this
      }
    },
    botId: 'bot-123',
    secret: 'private-sdk-secret',
    allowedSenderId: 'sender-123',
    onConnected: value => connected.push(value),
    onOnline: value => online.push(value),
    onOffline: value => offline.push(value),
    onMessage: value => messages.push(value),
    onError: error => errors.push(error.message),
    logger: { info: message => logs.push(message), error: message => logs.push(message) },
  })

  assert.equal(clientRef.options.botId, 'bot-123')
  assert.equal(clientRef.options.secret, 'private-sdk-secret')
  clientRef.emit('connected')
  assert.equal(connected.length, 1)
  assert.equal(online.length, 0)

  clientRef.emit('message.text', createFrame())
  assert.equal(messages.length, 0)
  clientRef.emit('authenticated')
  assert.equal(online.length, 1)

  clientRef.emit('message.text', createFrame({ chatid: 'different-chat' }))
  clientRef.emit('message.text', createFrame({ chattype: 'group' }))
  clientRef.emit('message.text', createFrame({ aibotid: 'other-bot' }))
  clientRef.emit('message.text', createFrame({ from: { userid: 'other-sender' } }))
  clientRef.emit('message.text', { ...createFrame(), cmd: 'other_callback' })
  assert.equal(messages.length, 0)

  const originalFrame = createFrame()
  clientRef.emit('message.text', originalFrame)
  assert.equal(messages.length, 1)
  const message = messages[0]
  assert.deepEqual({
    providerSenderId: message.providerSenderId,
    providerConversationId: message.providerConversationId,
    providerMessageId: message.providerMessageId,
    text: message.text,
    occurredAt: message.occurredAt,
  }, {
    providerSenderId: 'sender-123',
    providerConversationId: 'sender-123',
    providerMessageId: 'message-123',
    text: '测试正文',
    occurredAt: null,
  })
  assert.equal(Number.isSafeInteger(message.receivedAt), true)
  assert.equal(Object.hasOwn(message, 'response_url'), false)
  assert.equal(Object.hasOwn(message, 'quote'), false)

  const replyReceipt = await message.reply('确认收到')
  assert.equal(replyReceipt.accepted, true)
  assert.equal(Number.isFinite(Date.parse(replyReceipt.acknowledgedAt)), true)
  assert.deepEqual(clientRef.replyCalls[0].frame, { headers: { req_id: 'request-123' } })
  assert.equal(clientRef.replyCalls[0].content, '确认收到')
  assert.equal(clientRef.replyCalls[0].finish, true)
  assert.match(clientRef.replyCalls[0].streamId, /^[0-9a-f-]{36}$/u)

  clientRef.emit('error', new Error('request failed response_url=https://private.invalid/reply'))
  assert.equal(errors.length, 1)
  assert.equal(errors[0].includes('private.invalid'), false)
  assert.equal(logs.some(message => message.includes('private.invalid')), false)

  clientRef.emit('disconnected', 'network down')
  assert.equal(offline.length, 1)
  assert.equal(online.length, 1)
  transport.stop()
  assert.equal(clientRef.disconnectCalls, 1)
  assert.equal(offline.length, 1)
})

test('没有允许的发送者时只接受显式有效私聊帧', () => {
  const messages = []
  let client
  const transport = startWeComTransport({
    WSClient: class extends FakeWSClient {
      constructor(options) {
        super(options)
        client = this
      }
    },
    botId: 'bot-123',
    secret: 'private-sdk-secret',
    onMessage: message => messages.push(message),
  })

  client.emit('authenticated')
  const noChatIdFrame = createFrame()
  delete noChatIdFrame.body.chatid
  client.emit('message.text', noChatIdFrame)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].providerConversationId, 'sender-123')
  transport.close()
})

test('SDK 回复错误不会被当作已接受', async () => {
  let client
  const messages = []
  const transport = startWeComTransport({
    WSClient: class extends FakeWSClient {
      constructor(options) {
        super(options)
        client = this
      }
    },
    botId: 'bot-123',
    secret: 'private-sdk-secret',
    onMessage: message => messages.push(message),
  })

  client.emit('authenticated')
  client.emit('message.text', createFrame())
  client.replyAcknowledgement = { errcode: 40001, errmsg: 'private failure details' }
  await assert.rejects(messages[0].reply('测试回复'), /未收到成功确认/u)
  transport.stop()
})

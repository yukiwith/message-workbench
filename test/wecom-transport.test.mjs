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

function setRequestId(frame, requestId) {
  frame.headers.req_id = requestId
  return frame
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

test('同一长连接复用获准私聊与授权群，精确校验群 @ 并绑定各自回复帧', async () => {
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
    allowedSenderId: 'sender-123',
    botDisplayName: '测试机器人',
    groups: [{
      providerConversationId: 'group-room',
      displayName: '合成测试群',
      verifiedAt: '2026-12-17T03:05:00Z',
      allowedSenderIds: ['sender-123'],
    }],
    onMessage: message => messages.push(message),
  })

  const directFrame = setRequestId(createFrame(), 'direct-request')
  const groupFrame = setRequestId(createFrame({
    chattype: 'group',
    chatid: 'group-room',
    text: { content: '@测试机器人 请看这条合成消息' },
  }), 'group-request')
  delete groupFrame.body.create_time

  client.emit('message.text', directFrame)
  const unauthenticatedGroup = setRequestId(createFrame({
    chattype: 'group',
    chatid: 'group-room',
    text: { content: '@测试机器人 尚未认证' },
  }), 'unauthenticated-group-request')
  client.emit('message.text', unauthenticatedGroup)
  assert.equal(messages.length, 0)

  client.emit('authenticated')
  client.emit('message.text', directFrame)
  client.emit('message.text', groupFrame)
  client.emit('message.text', createFrame({
    chattype: 'group',
    chatid: 'unlisted-room',
    text: { content: '@测试机器人 不在允许列表' },
  }))
  client.emit('message.text', createFrame({
    chattype: 'group',
    chatid: 'group-room',
    from: { userid: 'other-sender' },
    text: { content: '@测试机器人 未授权发送者' },
  }))
  client.emit('message.text', createFrame({
    chattype: 'group',
    chatid: 'group-room',
    text: { content: '这条消息没有 @ 机器人' },
  }))
  client.emit('message.text', createFrame({
    chattype: 'group',
    chatid: 'group-room',
    text: { content: '@其他机器人 不能借此接入' },
  }))
  client.emit('message.text', createFrame({
    chattype: 'group',
    chatid: 'group-room',
    text: { content: '@测试机器人名称边界不匹配' },
  }))
  client.emit('message.text', { ...groupFrame, cmd: 'forged_callback' })

  assert.equal(messages.length, 2)
  const [directMessage, groupMessage] = messages
  assert.deepEqual({
    providerSenderId: directMessage.providerSenderId,
    providerConversationId: directMessage.providerConversationId,
    conversationType: directMessage.conversationType,
    mentionsBot: directMessage.mentionsBot,
    text: directMessage.text,
  }, {
    providerSenderId: 'sender-123',
    providerConversationId: 'sender-123',
    conversationType: 'direct',
    mentionsBot: false,
    text: '测试正文',
  })
  assert.deepEqual({
    providerSenderId: groupMessage.providerSenderId,
    providerConversationId: groupMessage.providerConversationId,
    conversationType: groupMessage.conversationType,
    mentionsBot: groupMessage.mentionsBot,
    text: groupMessage.text,
    occurredAt: groupMessage.occurredAt,
  }, {
    providerSenderId: 'sender-123',
    providerConversationId: 'group-room',
    conversationType: 'group',
    mentionsBot: true,
    text: '请看这条合成消息',
    occurredAt: null,
  })

  await directMessage.reply('私聊回复')
  await groupMessage.reply('群聊回复')
  assert.deepEqual(client.replyCalls.map(call => call.frame), [
    { headers: { req_id: 'direct-request' } },
    { headers: { req_id: 'group-request' } },
  ])
  assert.deepEqual(client.replyCalls.map(call => call.content), ['私聊回复', '群聊回复'])

  client.emit('disconnected', 'network down')
  client.emit('connected')
  client.emit('authenticated')
  const reconnectedFrame = setRequestId(createFrame({
    chattype: 'group',
    chatid: 'group-room',
    text: { content: '@测试机器人 重连后的消息' },
  }), 'reconnected-group-request')
  client.emit('message.text', reconnectedFrame)
  assert.equal(messages.length, 3)
  await assert.rejects(groupMessage.reply('不得复用旧回复帧'))
  await messages[2].reply('重连后的群聊回复')
  assert.deepEqual(client.replyCalls[2].frame, { headers: { req_id: 'reconnected-group-request' } })
  transport.stop()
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

test('企微关闭失败可重试，停止后的 SDK 错误由传输层处理', async () => {
  const errors = []
  const transport = startWeComTransport({
    WSClient: class extends FakeWSClient {
      isConnected = true

      disconnect() {
        if (this.disconnectCalls === 0) {
          this.disconnectCalls++
          throw new Error('synthetic temporary disconnect failure')
        }
        this.isConnected = false
        super.disconnect()
        queueMicrotask(() => this.emit('error', new Error('synthetic late socket error')))
      }
    },
    botId: 'bot-123',
    secret: 'private-sdk-secret',
    onMessage() {},
    onError: error => errors.push(error.message),
  })

  assert.equal(transport.stop(), false)
  assert.equal(transport.stop(), true)
  await Promise.resolve()
  assert.deepEqual(errors, ['synthetic temporary disconnect failure'])
})

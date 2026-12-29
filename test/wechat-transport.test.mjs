import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  startWeChatTransport,
  WECHAT_PLUGIN_VERSION,
} from '../server/bridge/wechat-transport.mjs'

const accountId = 'fixture-weixin-account'
const allowedSenderId = 'user-fixture@im.wechat'
const token = 'fixture-token-never-printed'
const cursorBefore = 'opaque-cursor-before'
const cursorAfter = 'opaque-cursor-after'
const providerMessageId = '18446744073709551610'
const providerReplyId = '18446744073709551611'
const contextToken = 'context-token-from-this-message-frame'
const sourceTime = Date.now() - 5_000

function deferred() {
  let resolve
  let reject
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function response(body) {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function batchResponse(options = {}) {
  // Keep message_id as a JSON number above Number.MAX_SAFE_INTEGER so the
  // transport's lossless ID parser is exercised against the wire format.
  const context = Object.hasOwn(options, 'context') ? options.context : contextToken
  const contextProperty = context === undefined ? '' : `,"context_token":${JSON.stringify(context)}`
  return response(`{"ret":0,"msgs":[{"message_type":1,"message_state":2,"from_user_id":"${allowedSenderId}","to_user_id":"fixture-bot","create_time_ms":${sourceTime},"message_id":${providerMessageId}${contextProperty},"item_list":[{"type":1,"text_item":{"text":"这条消息来自已授权私聊"}}]}],"get_updates_buf":"${cursorAfter}"}`)
}

async function cursorFixture(t, label, value = cursorBefore) {
  const directory = await mkdtemp(path.join(os.tmpdir(), `workbench-wechat-${label}-`))
  await chmod(directory, 0o700)
  const cursorPath = path.join(directory, `${label}.sync.json`)
  await writeFile(cursorPath, JSON.stringify({ get_updates_buf: value }), { encoding: 'utf8', mode: 0o600 })
  t.after(async () => rm(directory, { recursive: true, force: true }))
  return { cursorPath, accountId: `${accountId}-${label}` }
}

function waitForAbort(signal) {
  return new Promise((_, reject) => {
    const abort = () => reject(new DOMException('Aborted', 'AbortError'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}

async function waitFor(promise, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}.`)), 5_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

test('微信直连在入站暂时失败时从原游标重试，保留原时间并只回复原会话', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'workbench-wechat-transport-'))
  await chmod(directory, 0o700)
  const cursorPath = path.join(directory, `${accountId}.sync.json`)
  await writeFile(cursorPath, JSON.stringify({ get_updates_buf: cursorBefore }), { encoding: 'utf8', mode: 0o600 })
  t.after(async () => rm(directory, { recursive: true, force: true }))

  const acceptedMessage = deferred()
  const advancedCursorRequested = deferred()
  const requests = []
  const observedEvents = []
  const onErrors = []
  const offlineEvents = []
  let activeTransport

  const fetchImpl = async (input, init) => {
    const url = new URL(input)
    const headers = new Headers(init.headers)
    assert.equal(url.protocol, 'https:')
    assert.equal(headers.get('authorization'), `Bearer ${token}`)
    assert.equal(headers.get('authorizationtype'), 'ilink_bot_token')
    assert.equal(headers.get('iLink-App-Id'), 'bot')
    assert.equal(headers.get('iLink-App-ClientVersion'), String((2 << 16) | (4 << 8) | 10))

    if (url.pathname.endsWith('/ilink/bot/getupdates')) {
      const payload = JSON.parse(init.body)
      requests.push({ path: url.pathname, cursor: payload.get_updates_buf })
      if (payload.get_updates_buf === cursorBefore) return batchResponse()
      if (payload.get_updates_buf === cursorAfter) {
        advancedCursorRequested.resolve()
        return new Promise((_, reject) => {
          if (init.signal.aborted) reject(new DOMException('Aborted', 'AbortError'))
          else init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
      }
      throw new Error('Unexpected fixture cursor.')
    }

    if (url.pathname.endsWith('/ilink/bot/sendmessage')) {
      const payload = JSON.parse(init.body)
      requests.push({ path: url.pathname, message: payload.msg, baseInfo: payload.base_info })
      return response(`{"ret":0,"message_id":${providerReplyId}}`)
    }

    throw new Error('Unexpected Weixin fixture endpoint.')
  }

  const baseOptions = {
    accountId,
    allowedSenderId,
    baseUrl: 'https://weixin-fixture.invalid',
    token,
    cursorPath,
    fetchImpl,
    onOnline() {},
    onOffline(error) { offlineEvents.push(error?.code) },
    onError(error) { onErrors.push(error) },
  }

  activeTransport = startWeChatTransport({
    ...baseOptions,
    onMessage: async event => {
      observedEvents.push(event)
      if (observedEvents.length === 1) throw new Error('synthetic bridge ingress rejection')
      const receipt = await event.reply('已收到')
      acceptedMessage.resolve({ event, receipt })
    },
  })
  t.after(async () => activeTransport?.stop())

  await waitFor(new Promise(resolve => {
    const poll = () => {
      const error = onErrors.find(item => item.code === 'WECHAT_CALLBACK_FAILED')
      if (error) resolve(error)
      else setTimeout(poll, 5)
    }
    poll()
  }), 'the simulated ingress rejection')
  assert.deepEqual(JSON.parse(await readFile(cursorPath, 'utf8')), { get_updates_buf: cursorBefore })
  assert.equal(requests.filter(item => item.path.endsWith('/getupdates')).length, 1)

  const { event, receipt } = await waitFor(acceptedMessage.promise, 'the successful message callback')
  await waitFor(advancedCursorRequested.promise, 'the next request using the advanced cursor')
  assert.deepEqual(JSON.parse(await readFile(cursorPath, 'utf8')), { get_updates_buf: cursorAfter })

  assert.equal(event.providerSenderId, allowedSenderId)
  assert.equal(event.providerConversationId, allowedSenderId)
  assert.equal(event.providerMessageId, providerMessageId)
  assert.equal(event.occurredAt, sourceTime)
  assert.ok(Number.isSafeInteger(event.receivedAt))
  assert.equal(event.text, '这条消息来自已授权私聊')
  assert.equal(receipt.accepted, true)
  assert.match(receipt.clientMessageId, /^openclaw-weixin:/u)
  assert.equal(receipt.providerMessageId, providerReplyId)

  const sends = requests.filter(item => item.path.endsWith('/sendmessage'))
  assert.equal(sends.length, 1)
  assert.equal(sends[0].message.to_user_id, allowedSenderId)
  assert.equal(sends[0].message.context_token, contextToken)
  assert.equal(sends[0].message.message_type, 2)
  assert.equal(sends[0].message.item_list[0].text_item.text, '已收到')
  assert.equal(sends[0].baseInfo.channel_version, '2.4.10')
  assert.equal(sends[0].baseInfo.channel_version, WECHAT_PLUGIN_VERSION)
  assert.equal(requests.filter(item => item.path.endsWith('/getupdates') && item.cursor === cursorBefore).length, 2)
  assert.equal(observedEvents.length, 2)
  assert.deepEqual(offlineEvents, [], 'workbench ingress retry keeps the authenticated poll alive')
  assert.equal(onErrors[0].code, 'WECHAT_CALLBACK_FAILED')
  assert.doesNotMatch(onErrors[0].message, /synthetic bridge ingress rejection|fixture-token-never-printed/u)

  await activeTransport.stop()
  activeTransport = undefined
})

async function runReplyResponse(t, label, rawResponse) {
  const { cursorPath, accountId: scopedAccountId } = await cursorFixture(t, label)
  const replyResult = deferred()
  const advancedCursorRequested = deferred()
  let sendCount = 0
  let activeTransport

  const fetchImpl = async (input, init) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/ilink/bot/getupdates')) {
      const payload = JSON.parse(init.body)
      if (payload.get_updates_buf === cursorBefore) return batchResponse()
      if (payload.get_updates_buf === cursorAfter) {
        advancedCursorRequested.resolve()
        return waitForAbort(init.signal)
      }
      throw new Error('Unexpected fixture cursor.')
    }
    if (url.pathname.endsWith('/ilink/bot/sendmessage')) {
      sendCount += 1
      return response(rawResponse)
    }
    throw new Error('Unexpected Weixin fixture endpoint.')
  }

  activeTransport = startWeChatTransport({
    accountId: scopedAccountId,
    allowedSenderId,
    baseUrl: 'https://weixin-fixture.invalid',
    token,
    cursorPath,
    fetchImpl,
    onOnline() {},
    onOffline() {},
    onError() {},
    async onMessage(event) {
      try {
        replyResult.resolve({ receipt: await event.reply('合成回执') })
      } catch (error) {
        replyResult.resolve({ error })
      }
    },
  })
  t.after(async () => activeTransport?.stop())

  const result = await waitFor(replyResult.promise, `${label} sendMessage response`)
  await waitFor(advancedCursorRequested.promise, `${label} cursor advancement`)
  await activeTransport.stop()
  activeTransport = undefined
  return { result, sendCount }
}

test('微信 sendMessage 只在 JSON 对象且 ret、errcode 均缺省或为数值零时确认 accepted', async t => {
  assert.equal(WECHAT_PLUGIN_VERSION, '2.4.10')

  const acceptedBodies = [
    ['empty-json-object', '{}'],
    ['ret-zero', '{"ret":0}'],
    ['errcode-zero', '{"errcode":0}'],
    ['both-zero', '{"ret":0,"errcode":0}'],
  ]
  for (const [label, rawResponse] of acceptedBodies) {
    const { result, sendCount } = await runReplyResponse(t, `accepted-${label}`, rawResponse)
    assert.equal(result.error, undefined, `${label} is accepted`)
    assert.equal(result.receipt.accepted, true)
    assert.equal(sendCount, 1, `${label} sends once`)
  }

  const rejectedBodies = [
    ['null-object', 'null', 'WECHAT_SEND_NOT_ACKNOWLEDGED'],
    ['array', '[]', 'WECHAT_SEND_NOT_ACKNOWLEDGED'],
    ['string', '"ok"', 'WECHAT_SEND_NOT_ACKNOWLEDGED'],
    ['ret-string-zero', '{"ret":"0"}', 'WECHAT_SEND_NOT_ACKNOWLEDGED'],
    ['ret-null', '{"ret":null}', 'WECHAT_SEND_NOT_ACKNOWLEDGED'],
    ['ret-nonzero', '{"ret":1}', 'WECHAT_SEND_NOT_ACKNOWLEDGED'],
    ['errcode-string-zero', '{"errcode":"0"}', 'WECHAT_SEND_NOT_ACKNOWLEDGED'],
    ['errcode-nonzero', '{"errcode":-14}', 'WECHAT_SEND_NOT_ACKNOWLEDGED'],
    ['one-zero-one-nonzero', '{"ret":0,"errcode":1}', 'WECHAT_SEND_NOT_ACKNOWLEDGED'],
    ['invalid-json', '{', 'WECHAT_INVALID_RESPONSE'],
  ]
  for (const [label, rawResponse, expectedCode] of rejectedBodies) {
    const { result, sendCount } = await runReplyResponse(t, `rejected-${label}`, rawResponse)
    assert.equal(result.error?.code, expectedCode, `${label} is not acknowledged`)
    assert.equal(sendCount, 1, `${label} is never automatically retried`)
  }
})

test('微信已授权文本即使没有可用 context_token 仍入箱并推进游标', async t => {
  for (const [label, context] of [['missing', undefined], ['blank', ' \t ']]) {
    const { cursorPath, accountId: scopedAccountId } = await cursorFixture(t, `context-${label}`)
    const observedEvent = deferred()
    const advancedCursorRequested = deferred()
    let sendCount = 0
    let activeTransport

    const fetchImpl = async (input, init) => {
      const url = new URL(input)
      if (url.pathname.endsWith('/ilink/bot/getupdates')) {
        const payload = JSON.parse(init.body)
        if (payload.get_updates_buf === cursorBefore) return batchResponse({ context })
        if (payload.get_updates_buf === cursorAfter) {
          advancedCursorRequested.resolve()
          return waitForAbort(init.signal)
        }
      }
      if (url.pathname.endsWith('/ilink/bot/sendmessage')) sendCount += 1
      throw new Error('Unexpected Weixin fixture endpoint.')
    }

    activeTransport = startWeChatTransport({
      accountId: scopedAccountId,
      allowedSenderId,
      baseUrl: 'https://weixin-fixture.invalid',
      token,
      cursorPath,
      fetchImpl,
      onOnline() {},
      onOffline() {},
      onError() {},
      onMessage(event) { observedEvent.resolve(event) },
    })
    t.after(async () => activeTransport?.stop())

    const event = await waitFor(observedEvent.promise, `${label} context message intake`)
    await waitFor(advancedCursorRequested.promise, `${label} cursor advancement`)
    assert.equal(event.providerSenderId, allowedSenderId)
    assert.equal(event.providerConversationId, allowedSenderId)
    assert.equal(event.providerMessageId, providerMessageId)
    assert.equal(event.occurredAt, sourceTime)
    assert.equal(event.text, '这条消息来自已授权私聊')
    assert.equal(Object.hasOwn(event, 'reply'), false)
    assert.equal(sendCount, 0)
    assert.deepEqual(JSON.parse(await readFile(cursorPath, 'utf8')), { get_updates_buf: cursorAfter })

    await activeTransport.stop()
    activeTransport = undefined
  }
})

async function runStaleTokenResponse(t, label, steps) {
  const { cursorPath, accountId: scopedAccountId } = await cursorFixture(t, `stale-${label}`)
  const offlineCodes = []
  const errorCodes = []
  let requestCount = 0
  const fetchImpl = async (input, init) => {
    const url = new URL(input)
    assert.ok(url.pathname.endsWith('/ilink/bot/getupdates'))
    requestCount += 1
    const step = steps[requestCount - 1]
    if (step.kind === 'network-error') throw new Error('synthetic network outage')
    if (step.kind === 'http-error') return new Response('', { status: step.status })
    return response(JSON.stringify(step.body))
  }

  const transport = startWeChatTransport({
    accountId: scopedAccountId,
    allowedSenderId,
    baseUrl: 'https://weixin-fixture.invalid',
    token,
    cursorPath,
    fetchImpl,
    onOnline() {},
    onOffline(error) { offlineCodes.push(error?.code) },
    onError(error) { errorCodes.push(error?.code) },
    onMessage() {},
  })
  t.after(() => transport.stop())
  await waitFor(transport.done, `${label} stale token shutdown`)
  return { requestCount, offlineCodes, errorCodes }
}

test('微信 getUpdates 在陈旧令牌或认证拒绝时转报 stale offline 并立即结束轮询', async t => {
  const cases = [
    {
      label: 'ret-after-network-offline',
      steps: [{ kind: 'network-error' }, { kind: 'json', body: { ret: -14 } }],
      expectedOffline: ['WECHAT_REQUEST_FAILED', 'WECHAT_TOKEN_STALE'],
    },
    {
      label: 'errcode',
      steps: [{ kind: 'json', body: { errcode: -14 } }],
      expectedOffline: ['WECHAT_TOKEN_STALE'],
    },
    {
      label: 'http-401',
      steps: [{ kind: 'http-error', status: 401 }],
      expectedOffline: ['WECHAT_TOKEN_STALE'],
    },
    {
      label: 'http-403',
      steps: [{ kind: 'http-error', status: 403 }],
      expectedOffline: ['WECHAT_TOKEN_STALE'],
    },
  ]

  for (const { label, steps, expectedOffline } of cases) {
    const result = await runStaleTokenResponse(t, label, steps)
    assert.equal(result.requestCount, steps.length, `${label} does not poll with the rejected token again`)
    assert.deepEqual(result.offlineCodes, expectedOffline, `${label} reports the stale condition after any prior offline`)
    assert.equal(result.errorCodes.at(-1), 'WECHAT_TOKEN_STALE')
  }
})

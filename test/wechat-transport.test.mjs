import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { startWeChatTransport } from '../server/bridge/wechat-transport.mjs'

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

function batchResponse() {
  // Keep message_id as a JSON number above Number.MAX_SAFE_INTEGER so the
  // transport's lossless ID parser is exercised against the wire format.
  return response(`{"ret":0,"msgs":[{"message_type":1,"message_state":2,"from_user_id":"${allowedSenderId}","to_user_id":"fixture-bot","create_time_ms":${sourceTime},"message_id":${providerMessageId},"context_token":"${contextToken}","item_list":[{"type":1,"text_item":{"text":"这条消息来自已授权私聊"}}]}],"get_updates_buf":"${cursorAfter}"}`)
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

test('微信直连在入站拒绝时保留游标，重放成功后传递原时间并只回复原会话', async t => {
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
  let activeTransport

  const fetchImpl = async (input, init) => {
    const url = new URL(input)
    const headers = new Headers(init.headers)
    assert.equal(url.protocol, 'https:')
    assert.equal(headers.get('authorization'), `Bearer ${token}`)
    assert.equal(headers.get('authorizationtype'), 'ilink_bot_token')
    assert.equal(headers.get('iLink-App-Id'), 'bot')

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
      requests.push({ path: url.pathname, message: payload.msg })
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
    onOffline() {},
    onError(error) { onErrors.push(error) },
  }

  activeTransport = startWeChatTransport({
    ...baseOptions,
    onMessage: async event => {
      observedEvents.push(event)
      throw new Error('synthetic bridge ingress rejection')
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
  await activeTransport.stop()

  activeTransport = startWeChatTransport({
    ...baseOptions,
    onMessage: async event => {
      observedEvents.push(event)
      const receipt = await event.reply('已收到')
      acceptedMessage.resolve({ event, receipt })
    },
  })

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
  assert.equal(requests.filter(item => item.path.endsWith('/getupdates') && item.cursor === cursorBefore).length, 2)
  assert.equal(observedEvents.length, 2)
  assert.equal(onErrors[0].code, 'WECHAT_CALLBACK_FAILED')
  assert.doesNotMatch(onErrors[0].message, /synthetic bridge ingress rejection|fixture-token-never-printed/u)

  await activeTransport.stop()
  activeTransport = undefined
})

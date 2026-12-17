import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import test from 'node:test'
import { createBridgeClient } from '../server/bridge/client.mjs'

const now = () => 1_765_850_000_000
const keyId = 'workbench_test_key'

function response(status, data, { redirected = false } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    redirected,
    async json() { return data },
  }
}

function makeClient({ secret = randomBytes(32), fetchImpl, origin = 'http://127.0.0.1:18789' } = {}) {
  return createBridgeClient({ origin, keyId, secret, now, fetchImpl })
}

test('签名覆盖实际 UTF-8 JSON 正文、方法、原始路径和 nonce', async () => {
  const secret = randomBytes(32)
  const body = { text: '请周五前完成说明 🧾', authorizationVersion: 7 }
  let captured
  const client = makeClient({
    secret,
    fetchImpl: async (url, options) => {
      captured = { url, options }
      return response(201, { status: 'stored' })
    },
  })

  const result = await client.request('post', '/bridge/v1/events', body)

  assert.deepEqual(result, { status: 201, data: { status: 'stored' } })
  assert.equal(captured.url, 'http://127.0.0.1:18789/bridge/v1/events')
  assert.equal(captured.options.method, 'POST')
  assert.equal(captured.options.redirect, 'error')
  assert.equal(captured.options.credentials, 'omit')
  const rawBody = Buffer.from(JSON.stringify(body), 'utf8')
  assert.deepEqual(Buffer.from(captured.options.body), rawBody)

  const headers = captured.options.headers
  assert.equal(headers['x-wb-key-id'], keyId)
  assert.equal(headers['x-wb-timestamp'], '1765850000')
  assert.match(headers['x-wb-nonce'], /^[0-9a-f-]{36}$/u)
  const bodyHash = createHash('sha256').update(rawBody).digest('hex')
  const canonical = ['POST', '/bridge/v1/events', headers['x-wb-timestamp'], headers['x-wb-nonce'], bodyHash].join('\n')
  const expected = createHmac('sha256', secret).update(canonical, 'utf8').digest('hex')
  assert.equal(headers['x-wb-signature'], expected)
})

test('空 GET 使用空字节摘要且不发送正文或 content-type', async () => {
  const secret = randomBytes(32)
  let captured
  const client = makeClient({
    secret,
    fetchImpl: async (url, options) => {
      captured = { url, options }
      return response(200, { status: 'disabled', authorizationVersion: 1 })
    },
  })

  const result = await client.request('GET', '/bridge/v1/connections/connection_1/state')

  assert.equal(captured.options.body, undefined)
  assert.equal(captured.options.headers['content-type'], undefined)
  const bodyHash = createHash('sha256').update(Buffer.alloc(0)).digest('hex')
  const headers = captured.options.headers
  const canonical = ['GET', '/bridge/v1/connections/connection_1/state', headers['x-wb-timestamp'], headers['x-wb-nonce'], bodyHash].join('\n')
  assert.equal(headers['x-wb-signature'], createHmac('sha256', secret).update(canonical, 'utf8').digest('hex'))
  assert.deepEqual(result, { status: 200, data: { status: 'disabled', authorizationVersion: 1 } })
})

test('非成功响应只暴露状态码和通用错误码，不泄漏响应正文', async () => {
  const secret = 'sensitive response fixture'
  const client = makeClient({
    fetchImpl: async () => response(401, { code: 'BRIDGE_AUTH_FAILED', message: secret }),
  })

  await assert.rejects(client.request('GET', '/bridge/v1/connections/connection_1/state'), error => {
    assert.equal(error.status, 401)
    assert.equal(error.code, 'BRIDGE_HTTP_ERROR')
    assert.doesNotMatch(error.message, /sensitive response fixture/u)
    assert.doesNotMatch(error.stack, /sensitive response fixture/u)
    return true
  })
})

test('请求超时会中止 fetch 并返回不含底层错误的状态码与错误码', async () => {
  let aborted = false
  const client = makeClient({
    fetchImpl: async (_url, options) => {
      options.signal.addEventListener('abort', () => { aborted = true }, { once: true })
      return new Promise(() => {})
    },
  })

  await assert.rejects(client.request('GET', '/bridge/v1/connections/connection_1/state'), error => {
    assert.equal(aborted, true)
    assert.equal(error.status, 0)
    assert.equal(error.code, 'BRIDGE_TIMEOUT')
    assert.doesNotMatch(error.message, /sensitive fetch detail/u)
    assert.doesNotMatch(error.stack, /sensitive fetch detail/u)
    return true
  })
})

test('重定向和错误 JSON 响应不会返回到调用方', async t => {
  await t.test('重定向拒绝', async () => {
    let redirectMode
    const client = makeClient({ fetchImpl: async (_url, options) => {
      redirectMode = options.redirect
      return response(302, { location: 'http://127.0.0.1:9999/private' })
    } })
    await assert.rejects(client.request('GET', '/bridge/v1/connections/connection_1/state'), error => {
      assert.equal(redirectMode, 'error')
      assert.equal(error.status, 302)
      assert.equal(error.code, 'BRIDGE_REDIRECT_REJECTED')
      assert.doesNotMatch(error.message, /private|9999/u)
      return true
    })
  })

  await t.test('无效 JSON', async () => {
    const client = makeClient({ fetchImpl: async () => ({
      status: 200,
      ok: true,
      redirected: false,
      async json() { throw new Error('sensitive response fixture') },
    }) })
    await assert.rejects(client.request('GET', '/bridge/v1/connections/connection_1/state'), error => {
      assert.equal(error.status, 200)
      assert.equal(error.code, 'BRIDGE_INVALID_RESPONSE')
      assert.doesNotMatch(error.message, /sensitive response fixture/u)
      return true
    })
  })
})

test('限制 origin、方法、路径、GET 正文与 secret 格式', async () => {
  for (const origin of [
    'https://127.0.0.1:18789',
    'http://localhost:18789',
    'http://127.0.0.1',
    'http://127.0.0.1:18789/api',
    'http://127.0.0.1:18789?next=/bridge',
    'http://127.0.0.1:018789',
  ]) {
    assert.throws(() => makeClient({ origin, fetchImpl: async () => response(200, {}) }), TypeError)
  }

  assert.throws(() => createBridgeClient({
    origin: 'http://127.0.0.1:18789', keyId, secret: 'a'.repeat(43), now, fetchImpl: async () => response(200, {}),
  }), TypeError)
  assert.throws(() => createBridgeClient({
    origin: 'http://127.0.0.1:18789', keyId, secret: Buffer.alloc(31), now, fetchImpl: async () => response(200, {}),
  }), TypeError)

  let calls = 0
  const client = makeClient({ fetchImpl: async () => { calls += 1; return response(200, {}) } })
  for (const path of [
    '/api/v1/health',
    'http://127.0.0.1:18789/bridge/v1/events',
    '/bridge/v1/events?x=1',
    '/bridge/v1/events#fragment',
    '/bridge/v1//events',
    '/bridge/v1/../events',
    '/bridge/v1/events%2fother',
  ]) {
    await assert.rejects(client.request('GET', path), TypeError)
  }
  await assert.rejects(client.request('DELETE', '/bridge/v1/events'), TypeError)
  await assert.rejects(client.request('GET', '/bridge/v1/events', {}), TypeError)
  await assert.rejects(client.request('POST', '/bridge/v1/events'), TypeError)
  assert.equal(calls, 0)
})

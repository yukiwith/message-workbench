import { createHash, createHmac, randomUUID } from 'node:crypto'

const keyIdPattern = /^[A-Za-z0-9_-]{1,64}$/u
const secretPattern = /^[A-Za-z0-9_-]{43}=?$/u
const bridgePathPattern = /^\/bridge\/v1\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/u
const allowedMethods = new Set(['GET', 'POST', 'PUT'])
const requestTimeoutMs = 5_000

class BridgeClientError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'BridgeClientError'
    this.status = status
    this.code = code
  }
}

function normalizeOrigin(origin) {
  if (typeof origin !== 'string' || origin.trim() !== origin) {
    throw new TypeError('origin 须为明确的本机 HTTP 源。')
  }

  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/u.exec(origin)
  if (!match) throw new TypeError('origin 只允许 http://127.0.0.1:端口。')
  const port = Number(match[1])
  if (port < 1 || port > 65_535 || String(port) !== match[1]) {
    throw new TypeError('origin 端口无效。')
  }

  return `http://127.0.0.1:${port}`
}

function normalizeSecret(secret) {
  if (Buffer.isBuffer(secret)) {
    if (secret.length !== 32) throw new TypeError('secret 须为 32 字节。')
    return Buffer.from(secret)
  }
  if (typeof secret !== 'string' || !secretPattern.test(secret)) {
    throw new TypeError('secret 须为 32 字节的规范 base64url 值。')
  }

  const bytes = Buffer.from(secret, 'base64url')
  const canonical = bytes.toString('base64url')
  if (bytes.length !== 32 || (secret !== canonical && secret !== `${canonical}=`)) {
    throw new TypeError('secret 须为 32 字节的规范 base64url 值。')
  }
  return bytes
}

function normalizeMethod(method) {
  if (typeof method !== 'string' || method.trim() !== method) {
    throw new TypeError('method 无效。')
  }
  const normalized = method.toUpperCase()
  if (!allowedMethods.has(normalized)) throw new TypeError('method 只支持 GET、POST 或 PUT。')
  return normalized
}

function normalizePath(path) {
  if (typeof path !== 'string' || !bridgePathPattern.test(path)) {
    throw new TypeError('path 须为不带查询参数的 /bridge/v1/ 路径。')
  }
  return path
}

function encodeBody(method, body) {
  if (method === 'GET') {
    if (body !== undefined) throw new TypeError('GET 请求不接受正文。')
    return null
  }
  if (body === undefined) throw new TypeError(`${method} 请求需要 JSON 正文。`)

  let json
  try {
    json = JSON.stringify(body)
  } catch {
    throw new TypeError('请求正文无法序列化为 JSON。')
  }
  if (typeof json !== 'string') throw new TypeError('请求正文无法序列化为 JSON。')
  return Buffer.from(json, 'utf8')
}

function currentTimestamp(now) {
  const milliseconds = now()
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
    throw new TypeError('now 须返回有效的毫秒时间戳。')
  }
  return String(Math.floor(milliseconds / 1000))
}

function httpError(status, code, message) {
  return new BridgeClientError(status, code, message)
}

export function createBridgeClient({ origin, keyId, secret, now = Date.now, fetchImpl = fetch } = {}) {
  const normalizedOrigin = normalizeOrigin(origin)
  if (typeof keyId !== 'string' || !keyIdPattern.test(keyId)) {
    throw new TypeError('keyId 格式无效。')
  }
  const signingSecret = normalizeSecret(secret)
  if (typeof now !== 'function') throw new TypeError('now 须为函数。')
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl 须为函数。')

  return {
    async request(method, path, body) {
      const normalizedMethod = normalizeMethod(method)
      const requestPath = normalizePath(path)
      const payload = encodeBody(normalizedMethod, body)
      const timestamp = currentTimestamp(now)
      const nonce = randomUUID()
      const rawBody = payload ?? Buffer.alloc(0)
      const bodyHash = createHash('sha256').update(rawBody).digest('hex')
      const canonical = [normalizedMethod, requestPath, timestamp, nonce, bodyHash].join('\n')
      const signature = createHmac('sha256', signingSecret).update(canonical, 'utf8').digest('hex')
      const headers = {
        'x-wb-key-id': keyId,
        'x-wb-timestamp': timestamp,
        'x-wb-nonce': nonce,
        'x-wb-signature': signature,
        accept: 'application/json',
      }
      if (payload !== null) headers['content-type'] = 'application/json'

      const controller = new AbortController()
      let timedOut = false
      let timer
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          controller.abort()
          reject(new Error('request timeout'))
        }, requestTimeoutMs)
      })
      const performRequest = async () => {
        const response = await fetchImpl(`${normalizedOrigin}${requestPath}`, {
          method: normalizedMethod,
          headers,
          body: payload ?? undefined,
          redirect: 'error',
          credentials: 'omit',
          signal: controller.signal,
        })

        const status = Number.isSafeInteger(response?.status) ? response.status : 0
        if (response?.redirected || (status >= 300 && status < 400)) {
          throw httpError(status, 'BRIDGE_REDIRECT_REJECTED', '桥接请求拒绝重定向。')
        }
        if (!response?.ok) throw httpError(status, 'BRIDGE_HTTP_ERROR', '桥接请求失败。')

        let data
        try {
          data = await response.json()
        } catch {
          throw httpError(status, 'BRIDGE_INVALID_RESPONSE', '桥接响应不是有效的 JSON。')
        }
        return { status, data }
      }

      try {
        return await Promise.race([
          Promise.resolve().then(performRequest),
          timeout,
        ])
      } catch (error) {
        if (timedOut || controller.signal.aborted) {
          throw httpError(0, 'BRIDGE_TIMEOUT', '桥接请求超时。')
        }
        if (error instanceof BridgeClientError) throw error
        throw httpError(0, 'BRIDGE_REQUEST_FAILED', '桥接请求未能完成。')
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

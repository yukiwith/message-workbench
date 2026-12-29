import { randomBytes } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

export const WECHAT_PLUGIN_VERSION = '2.4.10'
const appId = 'bot'
const messageType = { user: 1, bot: 2 }
const itemType = { text: 1 }
const messageState = { finish: 2 }
const defaultPollTimeoutMs = 35_000
const maxPollTimeoutMs = 60_000
const maxResponseBytes = 5 * 1024 * 1024
const maxCursorBytes = 1024 * 1024
const activeAccounts = new Map()
const losslessIdFields = new Set(['message_id', 'msg_id', 'svr_id'])

function transportError(message, code = 'WECHAT_TRANSPORT_ERROR', fatal = false) {
  const error = new Error(message)
  error.name = 'WeChatTransportError'
  error.code = code
  error.fatal = fatal
  return error
}

function validateProviderId(value, field) {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0
      || [...value].length > 256 || value.includes('\0') || !value.isWellFormed()) {
    throw transportError(`Weixin ${field} is missing or invalid.`, 'WECHAT_INVALID_MESSAGE', true)
  }
  return value
}

function validateOptions(options) {
  if (!options || typeof options !== 'object') throw new TypeError('options is required.')
  const { accountId, allowedSenderId, baseUrl, token, cursorPath, fetchImpl = fetch } = options
  if (typeof accountId !== 'string' || !accountId.trim() || accountId.trim() !== accountId) {
    throw new TypeError('accountId must be a non-empty scoped account identifier.')
  }
  validateProviderId(allowedSenderId, 'allowedSenderId')
  if (typeof token !== 'string' || !token.trim()) throw new TypeError('token is required.')
  if (typeof baseUrl !== 'string' || baseUrl.trim() !== baseUrl) throw new TypeError('baseUrl is invalid.')
  const url = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new TypeError('baseUrl must be an HTTPS origin without credentials, query, or fragment.')
  }
  if (typeof cursorPath !== 'string' || !isAbsolute(cursorPath)) {
    throw new TypeError('cursorPath must be an absolute path to the existing account cursor file.')
  }
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function.')
  for (const name of ['onOnline', 'onOffline', 'onMessage', 'onError']) {
    if (typeof options[name] !== 'function') throw new TypeError(`${name} must be a function.`)
  }
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) {
    throw new TypeError('signal must be an AbortSignal.')
  }
  return { ...options, accountId, baseUrl: url, token: token.trim(), cursorPath, fetchImpl }
}

function readCursor(cursorPath) {
  let info
  try {
    info = lstatSync(cursorPath)
  } catch {
    throw transportError('The existing Weixin cursor file is unavailable.', 'WECHAT_CURSOR_MISSING', true)
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxCursorBytes) {
    throw transportError('The existing Weixin cursor file is unsafe or too large.', 'WECHAT_CURSOR_INVALID', true)
  }

  let parsed
  try {
    const raw = readFileSync(cursorPath, 'utf8').replace(/^\uFEFF/u, '')
    parsed = JSON.parse(raw)
  } catch {
    throw transportError('The existing Weixin cursor file is unreadable.', 'WECHAT_CURSOR_INVALID', true)
  }
  if (typeof parsed?.get_updates_buf !== 'string' || parsed.get_updates_buf.length === 0
      || Buffer.byteLength(parsed.get_updates_buf, 'utf8') > maxCursorBytes) {
    throw transportError('The existing Weixin cursor is missing or empty.', 'WECHAT_CURSOR_INVALID', true)
  }
  return parsed.get_updates_buf
}

function persistCursor(cursorPath, previousCursor, nextCursor) {
  if (typeof nextCursor !== 'string' || nextCursor.length === 0) return previousCursor
  if (Buffer.byteLength(nextCursor, 'utf8') > maxCursorBytes) {
    throw transportError('Weixin returned an oversized cursor.', 'WECHAT_CURSOR_INVALID', true)
  }

  let info
  let current
  try {
    info = lstatSync(cursorPath)
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxCursorBytes) throw new Error('unsafe file')
    current = JSON.parse(readFileSync(cursorPath, 'utf8').replace(/^\uFEFF/u, ''))
  } catch {
    throw transportError('The Weixin cursor file changed or became unavailable.', 'WECHAT_CURSOR_CONFLICT', true)
  }
  if (current?.get_updates_buf !== previousCursor) {
    throw transportError('The Weixin cursor changed concurrently; refusing to overwrite it.', 'WECHAT_CURSOR_CONFLICT', true)
  }

  const temporaryPath = join(dirname(cursorPath), `.weixin-cursor-${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
  let fd
  try {
    fd = openSync(temporaryPath, 'wx', 0o600)
    writeFileSync(fd, JSON.stringify({ get_updates_buf: nextCursor }), 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temporaryPath, cursorPath)
    return nextCursor
  } catch {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
    try { unlinkSync(temporaryPath) } catch {}
    throw transportError('Could not persist the Weixin cursor safely.', 'WECHAT_CURSOR_WRITE_FAILED', true)
  }
}

// Match the official plugin's lossless conversion for uint64 message IDs.
function parseWeixinJson(rawText) {
  let output = ''
  let index = 0
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++]
      continue
    }

    const stringStart = index++
    let escaped = false
    while (index < rawText.length) {
      const char = rawText[index++]
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') break
    }
    const stringToken = rawText.slice(stringStart, index)
    output += stringToken

    let cursor = index
    while (/\s/u.test(rawText[cursor] ?? '')) cursor++
    if (rawText[cursor] !== ':') continue

    let key
    try { key = JSON.parse(stringToken) } catch { continue }
    if (typeof key !== 'string' || !losslessIdFields.has(key)) continue

    output += rawText.slice(index, cursor + 1)
    cursor++
    while (/\s/u.test(rawText[cursor] ?? '')) output += rawText[cursor++]
    const numberStart = cursor
    if (rawText[cursor] === '-') cursor++
    while (/\d/u.test(rawText[cursor] ?? '')) cursor++
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === '-')) {
      output += `"${rawText.slice(numberStart, cursor)}"`
      index = cursor
    } else {
      index = numberStart
    }
  }
  return JSON.parse(output)
}

function randomWechatUin() {
  const uint32 = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uint32), 'utf8').toString('base64')
}

function headersFor(token) {
  const [major = 0, minor = 0, patch = 0] = WECHAT_PLUGIN_VERSION.split('.').map(value => Number.parseInt(value, 10))
  const clientVersion = ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff)
  return {
    'content-type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    Authorization: `Bearer ${token}`,
    'X-WECHAT-UIN': randomWechatUin(),
    'iLink-App-Id': appId,
    'iLink-App-ClientVersion': String(clientVersion),
  }
}

function endpoint(baseUrl, path) {
  return new URL(path, baseUrl)
}

async function readResponse(response, operation) {
  if (!response || !Number.isSafeInteger(response.status)) {
    throw transportError(`Weixin ${operation} returned an invalid HTTP response.`, 'WECHAT_INVALID_RESPONSE', true)
  }
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    throw transportError(`Weixin ${operation} attempted a redirect.`, 'WECHAT_REDIRECT_REJECTED', true)
  }
  if (!response.ok) {
    if (operation === 'getUpdates' && (response.status === 401 || response.status === 403)) {
      throw transportError('Weixin getUpdates rejected the account token.', 'WECHAT_TOKEN_STALE', true)
    }
    const fatal = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429
    throw transportError(`Weixin ${operation} failed with HTTP ${response.status}.`, 'WECHAT_HTTP_ERROR', fatal)
  }
  const length = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(length) && length > maxResponseBytes) {
    throw transportError(`Weixin ${operation} returned an oversized response.`, 'WECHAT_RESPONSE_TOO_LARGE', true)
  }
  let rawText
  try { rawText = await response.text() } catch {
    throw transportError(`Could not read the Weixin ${operation} response.`, 'WECHAT_INVALID_RESPONSE')
  }
  if (Buffer.byteLength(rawText, 'utf8') > maxResponseBytes) {
    throw transportError(`Weixin ${operation} returned an oversized response.`, 'WECHAT_RESPONSE_TOO_LARGE', true)
  }
  try { return parseWeixinJson(rawText) } catch {
    throw transportError(`Weixin ${operation} returned invalid JSON.`, 'WECHAT_INVALID_RESPONSE', true)
  }
}

function withTimeout(parentSignal, timeoutMs) {
  const controller = new AbortController()
  const abortFromParent = () => controller.abort(parentSignal?.reason)
  if (parentSignal?.aborted) abortFromParent()
  else parentSignal?.addEventListener('abort', abortFromParent, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('request timeout')), timeoutMs)
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', abortFromParent)
    },
  }
}

async function requestJson({ fetchImpl, baseUrl, token, path, body, signal, timeoutMs, operation }) {
  const request = withTimeout(signal, timeoutMs)
  try {
    const response = await fetchImpl(endpoint(baseUrl, path), {
      method: 'POST',
      headers: headersFor(token),
      body: JSON.stringify(body),
      redirect: 'error',
      credentials: 'omit',
      signal: request.signal,
    })
    return await readResponse(response, operation)
  } catch (error) {
    if (signal?.aborted) throw transportError('Weixin transport was stopped.', 'WECHAT_ABORTED', true)
    if (error?.name === 'AbortError') {
      throw transportError(`Weixin ${operation} timed out.`, 'WECHAT_TIMEOUT')
    }
    if (error?.name === 'WeChatTransportError') throw error
    throw transportError(`Weixin ${operation} could not complete.`, 'WECHAT_REQUEST_FAILED')
  } finally {
    request.cleanup()
  }
}

function isTextDirectUserMessage(message) {
  if (message?.message_type !== messageType.user) return false
  if (message.group_id !== undefined && message.group_id !== null && message.group_id !== '') return false
  if (!Array.isArray(message.item_list) || message.item_list.length !== 1) return false
  return message.item_list[0]?.type === itemType.text
}

function isJsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasAcceptedApiStatus(value) {
  return isJsonObject(value)
    && ['ret', 'errcode'].every(field => !Object.hasOwn(value, field) || value[field] === 0)
}

function normalizedMessage(message, receivedAt, signal, fetchImpl, baseUrl, token) {
  const providerSenderId = validateProviderId(message.from_user_id, 'from_user_id')
  const providerConversationId = providerSenderId
  const providerMessageId = typeof message.message_id === 'string' && message.message_id.trim()
    ? message.message_id.trim()
    : message.item_list?.map(item => item?.msg_id).find(id => typeof id === 'string' && id.trim())?.trim()
  validateProviderId(providerMessageId, 'message_id')

  if (!Number.isSafeInteger(message.create_time_ms) || message.create_time_ms <= 0
      || message.create_time_ms > 8_640_000_000_000_000) {
    throw transportError('Weixin create_time_ms is missing or invalid.', 'WECHAT_INVALID_MESSAGE', true)
  }
  const item = message.item_list[0]
  const text = item.text_item?.text
  if (typeof text !== 'string' || text.length === 0) {
    throw transportError('Weixin text message is missing text.', 'WECHAT_INVALID_MESSAGE', true)
  }
  const contextToken = message.context_token
  const event = {
    providerSenderId,
    providerConversationId,
    providerMessageId,
    text,
    occurredAt: message.create_time_ms,
    receivedAt,
  }
  if (typeof contextToken === 'string' && contextToken.trim().length > 0) {
    let replyAttempted = false
    event.reply = async replyText => {
      if (replyAttempted) throw transportError('A Weixin message reply may only be attempted once.', 'WECHAT_REPLY_ALREADY_ATTEMPTED', true)
      if (signal.aborted) throw transportError('Weixin transport was stopped.', 'WECHAT_ABORTED', true)
      if (typeof replyText !== 'string' || replyText.length === 0 || [...replyText].length > 4000) {
        throw new TypeError('reply text must contain 1 to 4000 characters.')
      }

      replyAttempted = true
      const clientMessageId = `openclaw-weixin:${Date.now()}-${randomBytes(4).toString('hex')}`
      const response = await requestJson({
        fetchImpl,
        baseUrl,
        token,
        path: 'ilink/bot/sendmessage',
        signal,
        timeoutMs: 15_000,
        operation: 'sendMessage',
        body: {
          msg: {
            from_user_id: '',
            to_user_id: providerSenderId,
            client_id: clientMessageId,
            message_type: messageType.bot,
            message_state: messageState.finish,
            item_list: [{ type: itemType.text, text_item: { text: replyText } }],
            context_token: contextToken,
          },
          base_info: { channel_version: WECHAT_PLUGIN_VERSION, bot_agent: 'OpenClaw' },
        },
      })
      if (!hasAcceptedApiStatus(response)) {
        throw transportError('Weixin sendMessage was not acknowledged by the platform.', 'WECHAT_SEND_NOT_ACKNOWLEDGED', true)
      }
      return {
        accepted: true,
        clientMessageId,
        ...(typeof response.message_id === 'string' && response.message_id.trim()
          ? { providerMessageId: response.message_id.trim() }
          : {}),
      }
    }
  }
  return event
}

async function invoke(callback, ...args) {
  try { await callback(...args) } catch {}
}

function retryDelay(attempt) {
  return Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5))
}

function waitForRetry(signal, delayMs) {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, delayMs)
    signal.addEventListener('abort', finish, { once: true })
  })
}

function waitUntilStopped(signal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const finish = () => {
      signal.removeEventListener('abort', finish)
      resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted) finish()
  })
}

/**
 * Start one authenticated Weixin long-poll transport for an already scoped account.
 * The caller must stop the OpenClaw poller for this account before starting this one.
 */
export function startWeChatTransport(input) {
  const options = validateOptions(input)
  const { accountId, allowedSenderId, baseUrl, token, cursorPath, fetchImpl } = options
  if (activeAccounts.has(accountId) || [...activeAccounts.values()].includes(cursorPath)) {
    throw transportError('A Weixin poller is already active for this account.', 'WECHAT_POLLER_ALREADY_ACTIVE', true)
  }

  activeAccounts.set(accountId, cursorPath)
  let cursor
  try {
    cursor = readCursor(cursorPath)
  } catch (error) {
    activeAccounts.delete(accountId)
    throw error
  }

  const controller = new AbortController()
  const externalAbort = () => controller.abort(options.signal?.reason)
  if (options.signal?.aborted) externalAbort()
  else options.signal?.addEventListener('abort', externalAbort, { once: true })

  let online = false
  let offlineReported = false
  let pollTimeoutMs = defaultPollTimeoutMs
  let consecutiveFailures = 0

  const reportOnline = async () => {
    if (online) return
    online = true
    offlineReported = false
    await invoke(options.onOnline)
  }

  const reportOffline = async (error, force = false) => {
    online = false
    if (offlineReported && !force) return
    offlineReported = true
    await invoke(options.onOffline, error)
  }

  const done = (async () => {
    try {
      while (!controller.signal.aborted) {
        let response
        try {
          response = await requestJson({
            fetchImpl,
            baseUrl,
            token,
            path: 'ilink/bot/getupdates',
            signal: controller.signal,
            timeoutMs: pollTimeoutMs + 5_000,
            operation: 'getUpdates',
            body: {
              get_updates_buf: cursor,
              base_info: { channel_version: WECHAT_PLUGIN_VERSION, bot_agent: 'OpenClaw' },
            },
          })
          const stale = response?.ret === -14 || response?.errcode === -14
          if (stale) {
            throw transportError(
              'Weixin getUpdates rejected the account token.',
              'WECHAT_TOKEN_STALE',
              true,
            )
          }
          if (!hasAcceptedApiStatus(response)) {
            throw transportError('Weixin getUpdates returned an unsuccessful platform status.', 'WECHAT_API_ERROR')
          }
          if (response.msgs !== undefined && !Array.isArray(response.msgs)) {
            throw transportError('Weixin getUpdates returned an invalid message list.', 'WECHAT_INVALID_RESPONSE', true)
          }
        } catch (error) {
          if (controller.signal.aborted) break
          await invoke(options.onError, error)
          if (error?.code === 'WECHAT_TOKEN_STALE') {
            await reportOffline(error, true)
            break
          }
          await reportOffline(error)
          consecutiveFailures++
          await waitForRetry(controller.signal, retryDelay(consecutiveFailures - 1))
          continue
        }

        if (Number.isFinite(response.longpolling_timeout_ms) && response.longpolling_timeout_ms > 0) {
          pollTimeoutMs = Math.min(maxPollTimeoutMs, Math.max(1_000, response.longpolling_timeout_ms))
        }
        await reportOnline()

        const messages = response.msgs ?? []
        let callbackFailure
        try {
          for (const message of messages) {
            if (controller.signal.aborted) break
            if (message?.from_user_id !== allowedSenderId) continue
            if (!isTextDirectUserMessage(message)) continue
            let event
            try {
              event = normalizedMessage(
                message,
                Date.now(),
                controller.signal,
                fetchImpl,
                baseUrl,
                token,
              )
            } catch (error) {
              await invoke(options.onError, error)
              continue
            }
            try {
              await options.onMessage(event, { accountId, signal: controller.signal })
            } catch {
              callbackFailure = transportError(
                'The Weixin inbound callback failed; the cursor was not advanced.',
                'WECHAT_CALLBACK_FAILED',
              )
              break
            }
          }
          if (controller.signal.aborted) break
          if (callbackFailure) {
            await invoke(options.onError, callbackFailure)
            // The provider subscription is still active. Retry the batch using the last committed cursor.
            await waitForRetry(controller.signal, retryDelay(consecutiveFailures++))
            continue
          }
          const nextCursor = response.get_updates_buf
          if (typeof nextCursor === 'string' && nextCursor.length > 0 && nextCursor !== cursor) {
            cursor = persistCursor(cursorPath, cursor, nextCursor)
          }
          consecutiveFailures = 0
        } catch (error) {
          await invoke(options.onError, error)
          await reportOffline(error)
          await waitUntilStopped(controller.signal)
          break
        }
      }
    } finally {
      options.signal?.removeEventListener('abort', externalAbort)
      await reportOffline()
      activeAccounts.delete(accountId)
    }
  })()

  return {
    done,
    stop() {
      controller.abort()
      return done
    },
  }
}

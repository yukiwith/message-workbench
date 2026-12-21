import { randomUUID } from 'node:crypto'
import { isProviderId } from '../core/validation.mjs'
import { weComGroupRoutes } from './wecom-groups.mjs'

const messageCommand = 'aibot_msg_callback'
const maximumReplyBytes = 20_480

function safeMessage(value, secrets) {
  let message
  try {
    message = typeof value === 'string' ? value : String(value ?? '企微传输错误。')
  } catch {
    message = '企微传输错误。'
  }

  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) message = message.replaceAll(secret, '[已隐藏]')
  }
  return message
    .replace(/(\[server -> plugin\] cmd=aibot_(?:msg|event)_callback)[\s\S]*$/u, '$1 [已隐藏]')
    .replace(/("?response_url"?\s*:\s*)("[^"]*"|'[^']*'|[^,}\s]+)/giu, '$1"[已隐藏]"')
    .replace(/https?:\/\/[^\s"'<>]+/giu, '[链接已隐藏]')
}

function validTextFrame(frame, { botId, allowedSenderId, groupRoutes, mentionPattern }) {
  if (frame?.cmd !== messageCommand) return null
  const body = frame.body
  if (body?.aibotid !== botId || body.msgtype !== 'text'
      || !isProviderId(body.msgid) || !isProviderId(body.from?.userid)) return null
  if (typeof body.text?.content !== 'string') return null
  if (typeof frame.headers?.req_id !== 'string' || !frame.headers.req_id) return null

  const source = {
    providerSenderId: body.from.userid,
    providerMessageId: body.msgid,
    text: body.text.content,
    replyHeaders: { req_id: frame.headers.req_id },
  }

  if (body.chattype === 'single') {
    if (Object.hasOwn(body, 'chatid') && body.chatid !== source.providerSenderId) return null
    if (allowedSenderId !== undefined && source.providerSenderId !== allowedSenderId) return null
    if (groupRoutes.has(source.providerSenderId)) return null
    return { ...source, conversationType: 'direct', providerConversationId: source.providerSenderId,
      mentionsBot: false, occurredAt: null }
  }

  const group = body.chattype === 'group' ? groupRoutes.get(body.chatid) : undefined
  if (!group?.allowedSenderIds.has(source.providerSenderId) || body.chatid === source.providerSenderId) return null
  // The authenticated Bot API group callback supplies the routing signal. The
  // mention text is checked separately and a leading mention is removed for commands.
  const trimmed = source.text.trimStart()
  const mention = mentionPattern.exec(trimmed)
  if (!mention) return null
  const text = mention.index === 0 ? trimmed.slice(mention[0].length).trimStart() : source.text
  if (!text.trim()) return null
  let occurredAt = null
  if (Object.hasOwn(body, 'create_time')) {
    if (!Number.isSafeInteger(body.create_time) || body.create_time <= 0
        || !Number.isSafeInteger(body.create_time * 1000)) return null
    occurredAt = body.create_time * 1000
  }
  return {
    ...source, text, conversationType: 'group',
    providerConversationId: body.chatid, mentionsBot: true, occurredAt,
  }
}

export function startWeComTransport({
  WSClient,
  botId,
  secret,
  allowedSenderId,
  botDisplayName,
  groups = [],
  onConnected,
  onOnline,
  onOffline,
  onMessage,
  logger,
  onError,
} = {}) {
  if (typeof WSClient !== 'function') throw new TypeError('WSClient 须为已加载的企微 SDK 客户端类。')
  if (!isProviderId(botId)) throw new TypeError('botId 无效。')
  if (typeof secret !== 'string' || secret.length === 0) throw new TypeError('企微 secret 无效。')
  if (allowedSenderId !== undefined && !isProviderId(allowedSenderId)) {
    throw new TypeError('allowedSenderId 无效。')
  }
  const groupRoutes = weComGroupRoutes(groups)
  if (groupRoutes.size && (typeof botDisplayName !== 'string' || !botDisplayName.trim()
      || botDisplayName !== botDisplayName.trim() || !botDisplayName.isWellFormed())) {
    throw new TypeError('启用企微授权群须提供机器人显示名称。')
  }
  const mentionPattern = groupRoutes.size ? new RegExp(`${RegExp.escape(`@${botDisplayName}`)}(?=\\s|$)`, 'u') : null
  if (typeof onMessage !== 'function') throw new TypeError('onMessage 必须是函数。')
  for (const [name, callback] of Object.entries({ onConnected, onOnline, onOffline, onError })) {
    if (callback !== undefined && typeof callback !== 'function') {
      throw new TypeError(`${name} 必须是函数。`)
    }
  }

  const secrets = [secret, botId]
  function writeLog(level, message) {
    try {
      logger?.[level]?.(safeMessage(message, secrets))
    } catch {
      // Logging must not break message delivery.
    }
  }

  function reportError(error) {
    const safeError = new Error(safeMessage(error instanceof Error ? error.message : error, secrets))
    writeLog('error', safeError.message)
    if (typeof onError === 'function') {
      try {
        Promise.resolve(onError(safeError)).catch(() => {})
      } catch {
        // A reporting callback must not escape the SDK event handler.
      }
    }
  }

  function notify(callback, details) {
    if (typeof callback !== 'function') return
    try {
      Promise.resolve(callback(details)).catch(reportError)
    } catch (error) {
      reportError(error)
    }
  }

  const sdkLogger = Object.fromEntries(['debug', 'info', 'warn', 'error'].map(level => [
    level,
    message => writeLog(level, message),
  ]))

  let client
  try {
    client = new WSClient({ botId, secret, logger: sdkLogger })
  } catch (error) {
    throw new Error(safeMessage(error instanceof Error ? error.message : error, secrets))
  }
  if (typeof client.on !== 'function' || typeof client.connect !== 'function'
      || typeof client.disconnect !== 'function' || typeof client.replyStream !== 'function') {
    throw new TypeError('企微 SDK 客户端缺少必要的连接、事件或同帧回复方法。')
  }

  let connected = false
  let subscription = null
  let stopped = false
  let disconnected = false
  const listeners = []

  function listen(eventName, handler) {
    client.on(eventName, handler)
    listeners.push([eventName, handler])
  }

  function markOffline(reason) {
    if (!connected && !subscription) return
    connected = false
    subscription = null
    notify(onOffline, {
      reason: safeMessage(reason, secrets),
      disconnectedAt: new Date(Date.now()).toISOString(),
    })
  }

  listen('connected', () => {
    if (stopped) return
    connected = true
    notify(onConnected, { connectedAt: new Date(Date.now()).toISOString() })
    writeLog('info', '企微 WebSocket 已连接，正在等待认证。')
  })

  listen('authenticated', () => {
    if (stopped || subscription) return
    subscription = {}
    notify(onOnline, { authenticatedAt: new Date(Date.now()).toISOString() })
    writeLog('info', '企微 Gateway 已认证。')
  })

  listen('disconnected', reason => markOffline(reason || 'disconnected'))
  listen('reconnecting', () => markOffline('reconnecting'))
  listen('event.disconnected_event', () => markOffline('server_disconnected'))
  listen('error', error => {
    if (!stopped) reportError(error)
  })
  listen('message.text', frame => {
    const activeSubscription = subscription
    if (stopped || !activeSubscription) return
    const message = validTextFrame(frame, { botId, allowedSenderId, groupRoutes, mentionPattern })
    if (!message) return

    const receivedAt = Date.now()
    const replyFrame = { headers: message.replyHeaders }
    const normalizedMessage = {
      providerSenderId: message.providerSenderId,
      providerConversationId: message.providerConversationId,
      providerMessageId: message.providerMessageId,
      conversationType: message.conversationType,
      mentionsBot: message.mentionsBot,
      text: message.text,
      occurredAt: message.occurredAt,
      receivedAt,
      reply: async text => {
        if (stopped || subscription !== activeSubscription) throw new Error('企微回复上下文已失效。')
        if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maximumReplyBytes) {
          throw new TypeError('企微回复内容必须为不超过 20 KiB 的文本。')
        }

        let acknowledgement
        try {
          acknowledgement = await client.replyStream(replyFrame, randomUUID(), text, true)
        } catch (error) {
          throw new Error(safeMessage(error instanceof Error ? error.message : error, secrets))
        }
        if (acknowledgement?.errcode !== 0
            || (acknowledgement.headers?.req_id !== undefined && acknowledgement.headers.req_id !== replyFrame.headers.req_id)) {
          throw new Error('企微回复未收到成功确认。')
        }
        return { accepted: true, acknowledgedAt: new Date(Date.now()).toISOString() }
      },
    }

    notify(onMessage, normalizedMessage)
  })

  function stop() {
    if (disconnected) return true
    if (!stopped) {
      stopped = true
      markOffline('transport_stopped')
      const removeListener = typeof client.off === 'function'
        ? client.off.bind(client)
        : client.removeListener?.bind(client)
      if (removeListener) {
        // The SDK can emit an error asynchronously when terminating a connecting socket.
        for (const [eventName, handler] of listeners) {
          if (eventName !== 'error') removeListener(eventName, handler)
        }
      }
    }
    try {
      client.disconnect()
      disconnected = client.isConnected !== true
    } catch (error) {
      reportError(error)
    }
    return disconnected
  }

  try {
    client.connect()
  } catch (error) {
    stop()
    const safeError = new Error(safeMessage(error instanceof Error ? error.message : error, secrets))
    reportError(safeError)
    throw safeError
  }

  return { stop, close: stop }
}

import { randomUUID } from 'node:crypto'
import { isProviderId } from '../core/validation.mjs'

const statusIntervalMs = 2_000
const statusLeaseMs = 6_000
const inboundWindowMs = 5 * 60_000
const replyWindowMs = 10_000

const textCapabilities = Object.freeze({
  intake: 'available', query: 'available', reply: 'available',
  group: 'unavailable', media: 'unavailable', proactive: 'unavailable',
})

export function createLiveDirectBridge({
  client, connectionId, channel, providerAccountId, senderId, gatewayVersion, pluginVersion,
  acceptUndatedLiveWeCom = false, verifiedAt = null, record = () => {}, now = Date.now,
}) {
  if (!['wecom', 'wechat'].includes(channel) || ![connectionId, providerAccountId, senderId].every(isProviderId)
      || (acceptUndatedLiveWeCom && channel !== 'wecom')) {
    throw new TypeError('实时桥接须限定一个已登记的渠道账号和私聊发送者。')
  }

  const statePath = `/bridge/v1/connections/${connectionId}/state`
  const title = channel === 'wecom' ? '企微' : '个人微信'
  let online = false
  let onlineSince = null
  let stopped = false
  let state = null
  let reported = null
  let refreshQueued = false
  let queue = Promise.resolve()

  function log(action, data = {}) {
    record({ channel, action, ...data })
  }

  function serialize(task) {
    const next = queue.then(task, task)
    queue = next.catch(() => {})
    return next
  }

  async function reconcile() {
    const startedAt = now()
    const observedConnection = onlineSince
    try {
      let { data } = await client.request('GET', statePath)
      if (['revoked', 'revoking'].includes(data.status)) {
        state = null
        return
      }
      const observation = online ? 'online' : 'offline'
      const hasVerifiedPeer = online && verifiedAt !== null
      const canIngest = hasVerifiedPeer && (channel === 'wechat' || acceptUndatedLiveWeCom)
      const observationKey = `${observation}/${String(verifiedAt)}/${canIngest}`
      if (reported !== observationKey && (online || !['binding_pending', 'expired'].includes(data.status))) {
        const references = hasVerifiedPeer ? {
          conversations: [{ providerConversationId: senderId, type: 'direct', displayName: `${title}本人私聊`, verifiedAt }],
          senders: [{ providerSenderId: senderId, displayName: `${title}测试发送者`, verifiedAt }],
        } : {}
        const { status, data: result } = await client.request('PUT', statePath, {
          authorizationVersion: data.authorizationVersion,
          providerAccountId,
          gatewayVersion,
          pluginVersion,
          observedState: observation,
          capabilities: canIngest ? textCapabilities : {},
          ...references,
        })
        data = result
        reported = observationKey
        log('gateway_reported', { observation, httpStatus: status, status: data.status, verifiedPeer: hasVerifiedPeer })
      }
      state = online && verifiedAt !== null && observedConnection === onlineSince
        ? { ...data, checkedAt: startedAt, onlineSince } : null
      return state
    } catch (error) {
      state = null
      reported = null
      log('gateway_report_failed', { httpStatus: error.status ?? 0 })
      return null
    }
  }

  const timer = setInterval(() => {
    if (stopped || !online || refreshQueued) return
    refreshQueued = true
    void serialize(reconcile).finally(() => { refreshQueued = false })
  }, statusIntervalMs)
  timer.unref()

  async function processMessage(message, snapshot) {
    const { providerSenderId, providerConversationId, providerMessageId, text, occurredAt, receivedAt, reply } = message
    const clock = now()
    if (!online || stopped || providerSenderId !== senderId || providerConversationId !== senderId
        || !isProviderId(providerMessageId) || typeof text !== 'string' || !text.trim()
        || !Number.isSafeInteger(receivedAt) || receivedAt < onlineSince
        || receivedAt > clock || receivedAt + statusLeaseMs < clock) return

    const hasSourceTime = Number.isSafeInteger(occurredAt) && occurredAt > 0
      && occurredAt >= receivedAt - inboundWindowMs && occurredAt <= receivedAt
    const hasApprovedLiveObservation = channel === 'wecom' && acceptUndatedLiveWeCom && occurredAt === null
    if (!hasSourceTime && !hasApprovedLiveObservation) return

    if (verifiedAt === null) {
      verifiedAt = new Date(receivedAt).toISOString()
      await reconcile()
      return
    }

    if (snapshot?.status !== 'enabled' || snapshot.onlineSince !== onlineSince
        || receivedAt < snapshot.checkedAt || receivedAt > snapshot.checkedAt + statusLeaseMs) return

    const authorizationVersion = snapshot.authorizationVersion
    const replyContextRef = randomUUID()
    const replyContextExpiresAt = receivedAt + replyWindowMs
    const withReply = typeof reply === 'function' && replyContextExpiresAt > now()
    let ingress
    try {
      ingress = await client.request('POST', '/bridge/v1/events', {
        version: 1,
        connectionId,
        authorizationVersion,
        providerAccountId,
        providerConversationId,
        providerMessageId,
        providerSenderId,
        conversationType: 'direct',
        mentionsBot: false,
        occurredAt: hasSourceTime ? new Date(occurredAt).toISOString() : null,
        sourceWindowVerified: true,
        text,
        ...(withReply ? { replyContextRef, replyContextExpiresAt: new Date(replyContextExpiresAt).toISOString() } : {}),
      })
    } catch (error) {
      log('inbound_failed', { httpStatus: error.status ?? 0 })
      // A rejected source is final. An unavailable workbench must leave the WeChat cursor uncommitted.
      if (![400, 409, 413, 422].includes(error.status)) throw error
      return
    }
    const { status, data } = ingress
    log('inbound_received', { httpStatus: status, disposition: data.disposition, originalTimeAvailable: hasSourceTime,
      duplicate: data.duplicate, messageId: data.messageId })
    if (!data.deliveryId || data.duplicate || !withReply) return

    try {
      const attemptId = randomUUID()
      const delivery = `/bridge/v1/deliveries/${data.deliveryId}`
      const { data: permit } = await client.request('POST', `${delivery}/consume`, { authorizationVersion, attemptId })
      let outcome = 'not_sent'
      let reasonCode = 'LIVE_CONTEXT_EXPIRED'
      if (online && !stopped && snapshot.onlineSince === onlineSince && permit.replyContextRef === replyContextRef
          && permit.attemptId === attemptId && Date.parse(permit.expiresAt) > now()) {
        try {
          await reply(permit.text)
          outcome = 'accepted'
        } catch {
          outcome = 'unknown'
          reasonCode = 'PROVIDER_OUTCOME_UNKNOWN'
        }
      }
      const { data: receipt } = await client.request('PUT', `${delivery}/attempts/${attemptId}/receipt`, {
        outcome,
        observedAt: new Date(now()).toISOString(),
        ...(outcome === 'accepted' ? {} : { reasonCode }),
      })
      log('reply_receipt', { disposition: data.disposition, state: receipt.state })
    } catch (error) {
      // The event is already persisted, even if the reply permit or receipt could not be recorded.
      log('reply_failed', { httpStatus: error.status ?? 0 })
    }
  }

  function onOffline() {
    online = false
    onlineSince = null
    state = null
    return serialize(reconcile)
  }

  return {
    onOnline() {
      if (stopped || online) return queue
      online = true
      onlineSince = now()
      return serialize(reconcile)
    },
    onOffline,
    onMessage(message) {
      const snapshot = state
      return serialize(() => processMessage(message, snapshot))
    },
    async stop() {
      stopped = true
      clearInterval(timer)
      await onOffline()
    },
  }
}

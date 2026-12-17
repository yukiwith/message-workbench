import { randomUUID } from 'node:crypto'
import { conversationQueryCommand } from '../core/conversation-queries.mjs'
import { validateMessageText } from '../core/messages.mjs'
import { isProviderId } from '../core/validation.mjs'
import { weComGroupRoutes } from './wecom-groups.mjs'

const statusIntervalMs = 2_000
const statusLeaseMs = 6_000
const inboundWindowMs = 5 * 60_000
const replyWindowMs = 10_000
const maxPendingPerConversation = 8
const rateWindowMs = 60_000
// Reserve half of the existing account and member limits for each type of conversation.
const eventsPerConversationType = 60
const queriesPerConversationType = 15

const textCapabilities = Object.freeze({
  intake: 'available', query: 'available', reply: 'available',
  group: 'unavailable', media: 'unavailable', proactive: 'unavailable',
})

function createQuota(eventLimit, queryLimit) {
  const events = []
  const queries = []
  return {
    canAccept(timestamp, isQuery) {
      const since = timestamp - rateWindowMs
      while (events.length && events[0] <= since) events.shift()
      while (queries.length && queries[0] <= since) queries.shift()
      return events.length < eventLimit && (!isQuery || queries.length < queryLimit)
    },
    record(timestamp, isQuery) {
      events.push(timestamp)
      if (isQuery) queries.push(timestamp)
    },
  }
}

export function createLiveDirectBridge({
  client, connectionId, channel, providerAccountId, senderId, gatewayVersion, pluginVersion,
  acceptUndatedLiveWeCom = false, groups = [], verifiedAt = null, record = () => {}, now = Date.now,
}) {
  if (!['wecom', 'wechat'].includes(channel) || ![connectionId, providerAccountId, senderId].every(isProviderId)
      || (acceptUndatedLiveWeCom && channel !== 'wecom')) {
    throw new TypeError('实时桥接须限定一个已登记的渠道账号和私聊发送者。')
  }
  const groupRoutes = weComGroupRoutes(groups)
  if (groupRoutes.has(senderId) || (channel !== 'wecom' && groupRoutes.size)) {
    throw new TypeError('授权群须属于企微，且与本人私聊使用不同的会话标识。')
  }
  const quotas = groupRoutes.size ? {
    direct: createQuota(eventsPerConversationType, queriesPerConversationType),
    group: createQuota(eventsPerConversationType, queriesPerConversationType),
  } : null
  const groupQuotas = new Map([...groupRoutes.keys()].map(conversationId => [conversationId, createQuota(
    Math.floor(eventsPerConversationType / groupRoutes.size),
    Math.max(1, Math.floor(queriesPerConversationType / groupRoutes.size)),
  )]))

  const statePath = `/bridge/v1/connections/${connectionId}/state`
  const title = channel === 'wecom' ? '企微' : '个人微信'
  let subscription = null
  let stopped = false
  let state = null
  let reported = null
  let refreshQueued = false
  let queue = Promise.resolve()
  const pending = new Map()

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
    const observedConnection = subscription
    try {
      let { data } = await client.request('GET', statePath)
      if (observedConnection !== subscription) return null
      if (['revoked', 'revoking'].includes(data.status)) {
        state = null
        return
      }
      const observation = subscription ? 'online' : 'offline'
      const hasVerifiedPeer = Boolean(subscription && verifiedAt !== null)
      const canIngest = hasVerifiedPeer && (channel === 'wechat' || acceptUndatedLiveWeCom || groupRoutes.size > 0)
      const observationKey = authorizationVersion =>
        `${String(authorizationVersion)}/${observation}/${String(verifiedAt)}/${canIngest}`
      if (reported !== observationKey(data.authorizationVersion)
          && (subscription || !['binding_pending', 'expired'].includes(data.status))) {
        const references = hasVerifiedPeer ? {
          conversations: [
            { providerConversationId: senderId, type: 'direct', displayName: `${title}本人私聊`, verifiedAt },
            ...[...groupRoutes.values()].map(group => ({
              providerConversationId: group.providerConversationId, type: 'group',
              displayName: group.displayName, verifiedAt: group.verifiedAt,
            })),
          ],
          senders: [{ providerSenderId: senderId, displayName: `${title}测试发送者`, verifiedAt }],
        } : {}
        const { status, data: result } = await client.request('PUT', statePath, {
          authorizationVersion: data.authorizationVersion,
          providerAccountId,
          gatewayVersion,
          pluginVersion,
          observedState: observation,
          capabilities: canIngest ? { ...textCapabilities, group: groupRoutes.size ? 'available' : 'unavailable' } : {},
          ...references,
        })
        data = result
        reported = observationKey(data.authorizationVersion)
        log('gateway_reported', { observation, httpStatus: status, status: data.status, verifiedPeer: hasVerifiedPeer })
      }
      state = subscription && verifiedAt !== null && observedConnection === subscription
        ? { ...data, checkedAt: startedAt, subscription } : null
      return state
    } catch (error) {
      state = null
      reported = null
      log('gateway_report_failed', { httpStatus: error.status ?? 0 })
      return null
    }
  }

  const timer = setInterval(() => {
    if (stopped || !subscription || refreshQueued) return
    refreshQueued = true
    void serialize(reconcile).finally(() => { refreshQueued = false })
  }, statusIntervalMs)
  timer.unref()

  function resolveConversation(message) {
    const { providerSenderId, providerConversationId, conversationType = 'direct' } = message
    if (conversationType === 'direct' && providerSenderId === senderId && providerConversationId === senderId) {
      return { kind: 'direct', acceptUndatedLive: acceptUndatedLiveWeCom }
    }
    const group = conversationType === 'group' && message.mentionsBot === true
      ? groupRoutes.get(providerConversationId) : undefined
    if (group?.allowedSenderIds.has(providerSenderId)) return { kind: 'group', undatedProbe: group.undatedProbe }
    return null
  }

  function enqueueConversation(conversationId, conversationType, process) {
    let lane = pending.get(conversationId)
    if (!lane) {
      lane = { tail: Promise.resolve(), size: 0 }
      pending.set(conversationId, lane)
    }
    if (lane.size >= maxPendingPerConversation) {
      log('conversation_queue_full', { conversationType })
      return Promise.resolve()
    }
    lane.size++
    const next = lane.tail.then(process)
    lane.tail = next.catch(() => {})
    return next.finally(() => {
      lane.size--
      if (!lane.size) pending.delete(conversationId)
    })
  }

  function reserveQuota(conversationId, conversationType, timestamp, text) {
    if (!quotas) return true
    const isQuery = Boolean(conversationQueryCommand(text))
    const typeQuota = quotas[conversationType]
    const groupQuota = conversationType === 'group' ? groupQuotas.get(conversationId) : undefined
    if (!typeQuota.canAccept(timestamp, isQuery) || (groupQuota && !groupQuota.canAccept(timestamp, isQuery))) {
      log('conversation_rate_limited', { conversationType })
      return false
    }
    typeQuota.record(timestamp, isQuery)
    groupQuota?.record(timestamp, isQuery)
    return true
  }

  async function processMessage(message, snapshot, activeSubscription, conversation) {
    const { providerSenderId, providerConversationId, providerMessageId, text, occurredAt, receivedAt, reply } = message
    const clock = now()
    if (!subscription || subscription !== activeSubscription || stopped
        || !isProviderId(providerMessageId) || typeof text !== 'string' || !text.trim()
        || !Number.isSafeInteger(receivedAt) || receivedAt < subscription.startedAt
        || receivedAt > clock || receivedAt + statusLeaseMs < clock) return

    // The platform's group timestamp has second precision.
    const groupSubscriptionStart = Math.floor(subscription.startedAt / 1000) * 1000
    const hasSourceTime = Number.isSafeInteger(occurredAt) && occurredAt > 0
      && occurredAt >= receivedAt - inboundWindowMs && occurredAt <= receivedAt
      && (conversation.kind !== 'group' || occurredAt >= groupSubscriptionStart)
    const probe = conversation.undatedProbe
    const matchesProbe = probe?.texts.has(text) && receivedAt >= probe.startsAt && clock < probe.expiresAt
    const hasApprovedLiveObservation = channel === 'wecom' && occurredAt === null
      && (conversation.acceptUndatedLive || matchesProbe)
    if (!hasSourceTime && !hasApprovedLiveObservation) return

    if (verifiedAt === null) {
      if (conversation.kind !== 'direct') return
      verifiedAt = new Date(receivedAt).toISOString()
      await reconcile()
      return
    }

    if (snapshot?.status !== 'enabled' || snapshot.subscription !== subscription
        || receivedAt < snapshot.checkedAt || receivedAt > snapshot.checkedAt + statusLeaseMs) return
    if (!reserveQuota(providerConversationId, conversation.kind, clock, text)) return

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
        conversationType: conversation.kind,
        mentionsBot: conversation.kind === 'group',
        occurredAt: hasSourceTime ? new Date(occurredAt).toISOString() : null,
        sourceWindowVerified: true,
        text,
        ...(withReply ? { replyContextRef, replyContextExpiresAt: new Date(replyContextExpiresAt).toISOString() } : {}),
      })
    } catch (error) {
      log('inbound_failed', { conversationType: conversation.kind, httpStatus: error.status ?? 0 })
      // A rejected source is final. An unavailable workbench must leave the WeChat cursor uncommitted.
      if (![400, 409, 413, 422].includes(error.status)) throw error
      return
    }
    const { status, data } = ingress
    log('inbound_received', { conversationType: conversation.kind, httpStatus: status, disposition: data.disposition,
      originalTimeAvailable: hasSourceTime,
      duplicate: data.duplicate, messageId: data.messageId })
    if (!data.deliveryId || data.duplicate || !withReply) return

    try {
      const attemptId = randomUUID()
      const delivery = `/bridge/v1/deliveries/${data.deliveryId}`
      const { data: permit } = await client.request('POST', `${delivery}/consume`, { authorizationVersion, attemptId })
      let outcome = 'not_sent'
      let reasonCode = 'LIVE_CONTEXT_EXPIRED'
      if (subscription === activeSubscription && !stopped && permit.replyContextRef === replyContextRef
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
      log('reply_receipt', { conversationType: conversation.kind, disposition: data.disposition, state: receipt.state })
    } catch (error) {
      // The event is already persisted, even if the reply permit or receipt could not be recorded.
      log('reply_failed', { conversationType: conversation.kind, httpStatus: error.status ?? 0 })
    }
  }

  function onOffline() {
    subscription = null
    state = null
    return serialize(reconcile)
  }

  return {
    onOnline() {
      if (stopped || subscription) return queue
      subscription = { startedAt: now() }
      return serialize(reconcile)
    },
    onOffline,
    onMessage(message) {
      const conversation = resolveConversation(message)
      if (!conversation) return Promise.resolve()
      if (quotas) {
        try { validateMessageText(message.text) } catch {
          log('inbound_text_invalid', { conversationType: conversation.kind })
          return Promise.resolve()
        }
      }
      const snapshot = state
      const activeSubscription = subscription
      const process = () => processMessage(message, snapshot, activeSubscription, conversation)
      return quotas ? enqueueConversation(message.providerConversationId, conversation.kind, process) : serialize(process)
    },
    async stop() {
      stopped = true
      clearInterval(timer)
      await onOffline()
      await Promise.all([...pending.values()].map(lane => lane.tail))
    },
  }
}

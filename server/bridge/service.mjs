import { randomUUID } from 'node:crypto'
import { activeCapability } from '../access/connections.mjs'
import { ApiError, notFound } from '../access/problem.mjs'
import { conversationQueryCommand } from '../core/conversation-queries.mjs'
import { validateMessageText } from '../core/messages.mjs'
import { isProviderId, readTimestamp } from '../core/validation.mjs'
import { inWriteTransaction } from '../storage/sqlite.mjs'
import { createClearedSources } from '../storage/cleared-sources.mjs'
import { createBridgeAuthenticator } from './auth.mjs'
import { createBridgeDeliveries } from './deliveries.mjs'

const windowMs = 60_000
const eventsPerConnection = 120
const queriesPerMember = 30

const sourceRows = `
  SELECT ca.id AS conversation_id, ca.type, ca.allow_intake, ca.allow_reply, ca.provider_conversation_id,
    sm.sender_ref, sm.provider_sender_id,
    CASE WHEN m.status = 'active' AND u.status = 'active' THEN sm.member_user_id END AS user_id
  FROM conversation_access ca
  JOIN sender_mappings sm ON sm.workspace_id = ca.workspace_id AND sm.connection_id = ca.connection_id
  LEFT JOIN memberships m ON m.workspace_id = sm.workspace_id AND m.user_id = sm.member_user_id
  LEFT JOIN users u ON u.id = sm.member_user_id
  WHERE ca.connection_id = ?
`

function isConnectionInScope(db, resolveBridgeConnectionIds, key, connectionId) {
  return resolveBridgeConnectionIds(db, key?.connectionIds ?? new Set()).has(connectionId)
}

function requireConnectionScope(db, resolveBridgeConnectionIds, key, connectionId) {
  if (!isConnectionInScope(db, resolveBridgeConnectionIds, key, connectionId)) throw notFound()
}

function readContext({ replyContextRef, replyContextExpiresAt }) {
  if (replyContextRef === undefined && replyContextExpiresAt === undefined) return null
  if (typeof replyContextRef !== 'string' || !replyContextRef.trim() || !replyContextRef.isWellFormed()
      || [...replyContextRef].length > 256 || /[\u0000-\u001f\u007f]/u.test(replyContextRef)) {
    throw new ApiError(422, 'INVALID_INPUT', '回复上下文须成对提供有效的引用和到期时间。')
  }
  return { replyContextRef, replyContextExpiresAt: readTimestamp(replyContextExpiresAt, 'replyContextExpiresAt') }
}

function checkRate({ total, oldest }, limit, timestamp) {
  if (total < limit) return
  const retryAfter = Math.max(1, Math.ceil((oldest + windowMs - timestamp) / 1000))
  throw new ApiError(429, 'RATE_LIMITED', '渠道收件或查询过于频繁，请稍后重试。', { retryAfter, retryable: true })
}

function ingressResult(row, duplicate) {
  return {
    eventId: row.id,
    disposition: row.disposition,
    messageId: row.message_id,
    deliveryId: row.delivery_id,
    duplicate,
  }
}

function verifiedProviderIds(event) {
  return [event.providerAccountId, event.providerConversationId, event.providerMessageId, event.providerSenderId]
    .every(isProviderId)
}

export function createBridgeService(db, {
  connections, channelIncidents, messages, conversationQueries, wecomBindings,
  resolveBridgeConnectionIds, bridgeDigest, keys, now = Date.now,
}) {
  if (typeof resolveBridgeConnectionIds !== 'function') {
    throw new TypeError('桥接服务需要精确连接作用域解析器。')
  }
  const getConnection = db.prepare(`
    SELECT workspace_id, channel, status, gateway_state, authorization_version, provider_account_id,
      capabilities_json, intake_authorized_at FROM connections WHERE id = ?
  `)
  const findEventSource = db.prepare(`${sourceRows} AND ca.provider_conversation_id = ? AND sm.provider_sender_id = ?`)
  const findReplySource = db.prepare(`${sourceRows} AND ca.id = ? AND sm.sender_ref = ?`)
  const findEvent = db.prepare(`
    SELECT e.id, e.content_hash, e.disposition, e.message_id, d.id AS delivery_id
    FROM bridge_events e LEFT JOIN bridge_deliveries d ON d.event_id = e.id
    WHERE e.workspace_id = ? AND e.connection_id = ? AND e.source_key = ?
  `)
  const findEventMessage = db.prepare('SELECT message_id FROM bridge_events WHERE id = ?')
  const saveEvent = db.prepare(`
    INSERT INTO bridge_events (id, workspace_id, connection_id, source_key, content_hash, disposition,
      message_id, query_user_id, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const countConnectionEvents = db.prepare(`
    SELECT count(*) AS total, min(received_at) AS oldest FROM bridge_events
    WHERE connection_id = ? AND received_at > ?
  `)
  const countMemberQueries = db.prepare(`
    SELECT count(*) AS total, min(received_at) AS oldest FROM bridge_events
    WHERE workspace_id = ? AND query_user_id = ? AND received_at > ?
  `)
  const isEnrollmentProofMessage = db.prepare(`
    SELECT 1 FROM wecom_bindings WHERE proof_message_digest = ?
  `)

  function resolveReply(delivery) {
    const connection = getConnection.get(delivery.connection_id)
    const target = findReplySource.get(delivery.connection_id, delivery.conversation_id, delivery.sender_ref)
    if (!connection || !target || target.allow_reply !== 1 || target.user_id !== delivery.member_user_id
        || connection.gateway_state !== 'online') return null
    const capabilities = JSON.parse(connection.capabilities_json)
    const group = target.type === 'group'
    if (!activeCapability(capabilities, 'reply')
        || (group && (connection.channel !== 'wecom' || !activeCapability(capabilities, 'group')))) return null

    if (delivery.purpose === 'ack') {
      const { message_id: messageId } = findEventMessage.get(delivery.event_id)
      return target.user_id && target.allow_intake === 1 && activeCapability(capabilities, 'intake')
        && messages.hasStoredMessage(delivery.workspace_id, messageId) ? '已收到，原文已保存。' : null
    }

    return conversationQueries.resolve({
      connectionId: delivery.connection_id,
      authorizationVersion: delivery.authorization_version,
      providerAccountId: connection.provider_account_id,
      providerConversationId: target.provider_conversation_id,
      providerSenderId: target.provider_sender_id,
      conversationType: target.type,
      mentionsBot: group,
    }, delivery.purpose)?.text ?? null
  }

  const deliveries = createBridgeDeliveries(db, {
    resolveReply,
    isConnectionInScope: (key, connectionId) => isConnectionInScope(db, resolveBridgeConnectionIds, key, connectionId),
    now,
  })
  const clearedSources = createClearedSources(db)

  return {
    authenticate: createBridgeAuthenticator(db, keys, { now }),
    consume: deliveries.consume,
    getAttempt: deliveries.getAttempt,
    recordReceipt: deliveries.recordReceipt,

    getState(key, connectionId) {
      requireConnectionScope(db, resolveBridgeConnectionIds, key, connectionId)
      return connections.getGatewayState(connectionId)
    },

    reportState(key, connectionId, report) {
      requireConnectionScope(db, resolveBridgeConnectionIds, key, connectionId)
      return connections.reportGatewayState(connectionId, report)
    },

    getWecomBinding(key, connectionId) {
      requireConnectionScope(db, resolveBridgeConnectionIds, key, connectionId)
      return wecomBindings.bridgeGet(key, connectionId)
    },

    reportWecomBinding(key, connectionId, report) {
      requireConnectionScope(db, resolveBridgeConnectionIds, key, connectionId)
      return wecomBindings.bridgeReport(key, connectionId, report)
    },

    verifyWecomBindingProof(key, connectionId, proof) {
      requireConnectionScope(db, resolveBridgeConnectionIds, key, connectionId)
      return wecomBindings.bridgeProof(key, connectionId, proof)
    },

    ingest(key, event) {
      const { connectionId, authorizationVersion, conversationType, mentionsBot, sourceWindowVerified,
        providerAccountId, providerConversationId, providerMessageId, providerSenderId, attachmentState = 'none' } = event
      requireConnectionScope(db, resolveBridgeConnectionIds, key, connectionId)
      const text = validateMessageText(event.text)
      const occurredAt = event.occurredAt === null ? null : readTimestamp(event.occurredAt, 'occurredAt')
      const context = readContext(event)
      const command = conversationQueryCommand(text)

      const result = inWriteTransaction(db, () => {
        const connection = getConnection.get(connectionId)
        if (!connection) throw notFound()
        if (connection.status !== 'enabled' || connection.gateway_state !== 'online'
            || connection.authorization_version !== authorizationVersion || connection.intake_authorized_at === null) {
          throw new ApiError(409, 'AUTHORIZATION_CHANGED', '连接未启用或授权已变更，请重新读取。')
        }

        const { workspace_id: workspaceId, channel } = connection
        const sourceKey = bridgeDigest('source', [workspaceId, channel, connectionId, providerConversationId, providerMessageId])
        const rejected = (status, reason, detail, firstMessageId) => {
          channelIncidents.record({ workspaceId, connectionId, reason, sourceTag: sourceKey.slice(0, 16), firstMessageId })
          return { error: new ApiError(status, reason, detail) }
        }

        if (!verifiedProviderIds(event)) return rejected(422, 'SOURCE_UNVERIFIED', '平台来源标识无效。')
        if (channel === 'wecom') {
          const proofDigest = bridgeDigest('wecom-binding-proof', [workspaceId, providerAccountId, providerMessageId])
          if (isEnrollmentProofMessage.get(proofDigest)) {
            throw new ApiError(422, 'SOURCE_UNVERIFIED', '企微绑定核验消息不作为普通入站消息处理。')
          }
        }
        const source = findEventSource.get(connectionId, providerConversationId, providerSenderId)
        const capabilities = JSON.parse(connection.capabilities_json)
        const mayIntake = source?.allow_intake === 1 && activeCapability(capabilities, 'intake')
        const mayReply = source?.allow_reply === 1 && activeCapability(capabilities, 'reply')
        const groupVerified = channel === 'wecom' && mentionsBot && activeCapability(capabilities, 'group')
        if (!sourceWindowVerified || (occurredAt !== null && occurredAt < connection.intake_authorized_at)
            || !source || connection.provider_account_id !== providerAccountId
            || source.type !== conversationType || (conversationType === 'group' && !groupVerified)
            || (command ? !mayIntake && !mayReply : !mayIntake || !source.user_id)) {
          return rejected(422, 'SOURCE_UNVERIFIED', '无法核验授权范围内的会话、发送者或消息来源。')
        }

        const contentHash = bridgeDigest('content', [providerAccountId, providerSenderId, conversationType, occurredAt, text, attachmentState])
        const timestamp = now()
        const messageSource = [workspaceId, channel, connectionId, providerConversationId, providerMessageId]
        if (clearedSources.has('bridge', [workspaceId, connectionId, sourceKey], timestamp)
            || clearedSources.has('message', messageSource, timestamp)) {
          throw new ApiError(409, 'SOURCE_CLEARED', '该来源对应的原文已清除，不能再次收件。')
        }
        const prior = findEvent.get(workspaceId, connectionId, sourceKey)
        if (prior) {
          if (prior.message_id && !messages.hasStoredMessage(workspaceId, prior.message_id)) {
            throw new ApiError(409, 'SOURCE_CLEARED', '该来源对应的原文已清除，不能再次收件。')
          }
          if (prior.content_hash !== contentHash) {
            return rejected(409, 'SOURCE_CONFLICT', '同一平台消息标识已关联不同内容。', prior.message_id)
          }
          return { statusCode: 200, view: ingressResult(prior, true) }
        }

        const windowStart = timestamp - windowMs
        checkRate(countConnectionEvents.get(connectionId, windowStart), eventsPerConnection, timestamp)
        if (command && source.user_id) {
          checkRate(countMemberQueries.get(workspaceId, source.user_id, windowStart), queriesPerMember, timestamp)
        }

        let messageId = null
        if (!command) {
          messageId = messages.storeChannelSource({ workspaceId, userId: source.user_id, channel, connectionId,
            conversationId: providerConversationId, sourceMessageId: providerMessageId, senderId: providerSenderId,
            occurredAt, text, attachmentState, timestamp })
          if (!messageId) {
            return rejected(409, 'SOURCE_CONFLICT', '该来源键已关联到无法核对的原文。',
              messages.findSourceMessageId(workspaceId, channel, connectionId, providerConversationId, providerMessageId))
          }
        }

        const id = randomUUID()
        const disposition = command ? 'query_registered' : 'stored'
        saveEvent.run(id, workspaceId, connectionId, sourceKey, contentHash, disposition,
          messageId, command ? source.user_id : null, timestamp)
        const deliveryId = mayReply && context?.replyContextExpiresAt > timestamp ? deliveries.enqueue({
          eventId: id, authorizationVersion, conversationId: source.conversation_id, senderRef: source.sender_ref,
          memberUserId: source.user_id, purpose: command ?? 'ack', ...context,
        }) : null
        return {
          statusCode: command ? 202 : 201,
          view: ingressResult({ id, disposition, message_id: messageId, delivery_id: deliveryId }, false),
        }
      })

      if (result.error) throw result.error
      return result
    },
  }
}

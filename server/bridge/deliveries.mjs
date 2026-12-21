import { createHash, randomUUID } from 'node:crypto'
import { ApiError, notFound } from '../access/problem.mjs'
import { inWriteTransaction } from '../storage/sqlite.mjs'
import { formatTimestamp, readTimestamp } from '../core/validation.mjs'

const attemptLimit = 2
const permitLifetimeMs = 15_000
const outcomes = new Set(['accepted', 'not_sent', 'failed', 'unknown'])
const purposes = new Set(['ack', 'today', 'upcoming'])
const reasonCodePattern = /^[A-Za-z0-9._-]{1,64}$/u

function invalidInput(detail) {
  throw new ApiError(422, 'INVALID_INPUT', detail)
}

function deliveryNotPending() {
  throw new ApiError(409, 'DELIVERY_NOT_PENDING', '该投递许可已失效或不能再次使用。')
}

function authorizationChanged() {
  throw new ApiError(409, 'AUTHORIZATION_CHANGED', '连接授权已变更或当前未启用。')
}

function requiredText(value, field, maxLength = 256) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')
      || Array.from(value).length > maxLength || !value.isWellFormed()) {
    invalidInput(`${field} 格式无效。`)
  }
  return value
}

function timestampNow(now) {
  const timestamp = now()
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new RangeError('当前时间无效。')
  return timestamp
}

function readSnapshot(db, read) {
  if (db.isTransaction) return read()
  db.exec('BEGIN')
  try {
    const result = read()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

function receiptInput(input = {}) {
  if (!outcomes.has(input.outcome)) invalidInput('outcome 无效。')
  const observedAt = readTimestamp(input.observedAt, 'observedAt')
  const reasonCode = input.reasonCode
  if (reasonCode !== undefined && reasonCode !== null
      && (typeof reasonCode !== 'string' || !reasonCodePattern.test(reasonCode))) {
    invalidInput('reasonCode 格式无效。')
  }
  if (input.outcome !== 'accepted' && reasonCode == null) invalidInput('非成功回执须提供 reasonCode。')

  const providerReceiptRef = input.providerReceiptRef
  if (providerReceiptRef !== undefined && providerReceiptRef !== null
      && (typeof providerReceiptRef !== 'string' || !providerReceiptRef.isWellFormed())) {
    invalidInput('providerReceiptRef 须为有效文本。')
  }

  const normalized = { outcome: input.outcome, observedAt: formatTimestamp(observedAt) }
  if (providerReceiptRef != null) {
    normalized.providerReceiptRefHash = createHash('sha256').update(providerReceiptRef, 'utf8').digest('hex')
  }
  if (reasonCode != null) normalized.reasonCode = reasonCode
  return { outcome: input.outcome, json: JSON.stringify(normalized), observedAt }
}

function storedReceipt(json) {
  return json === null ? null : JSON.parse(json)
}

function isCurrentAuthorization(row) {
  return row.connection_status === 'enabled'
    && row.connection_authorization_version === row.authorization_version
}

function requireCurrentAuthorization(row, requestedVersion) {
  if (!isCurrentAuthorization(row) || requestedVersion !== row.authorization_version) authorizationChanged()
}

function contextIsUsable(row, timestamp) {
  return typeof row.reply_context_ref === 'string'
    && row.reply_context_ref.length > 0
    && Number.isSafeInteger(row.reply_context_expires_at)
    && row.reply_context_expires_at > timestamp
}

function resolveEligibleText(resolveReply, row) {
  const text = resolveReply(row)
  if (text === null) return null
  if (typeof text !== 'string' || !text.trim() || !text.isWellFormed()) {
    throw new TypeError('resolveReply 须返回非空文本或 null。')
  }
  return text
}

export function createBridgeDeliveries(db, { resolveReply, isConnectionInScope = (key, connectionId) => key?.connectionIds?.has(connectionId), now = Date.now } = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('投递服务需要 SQLite 数据库。')
  if (typeof resolveReply !== 'function' || typeof now !== 'function') {
    throw new TypeError('投递服务需要回复解析函数和时钟。')
  }

  const readDelivery = db.prepare(`
    SELECT e.workspace_id, e.connection_id,
      c.status AS connection_status,
      c.authorization_version AS connection_authorization_version,
      d.*
    FROM bridge_deliveries d
    JOIN bridge_events e ON e.id = d.event_id
    JOIN connections c ON c.id = e.connection_id AND c.workspace_id = e.workspace_id
    WHERE d.id = ?
  `)
  const readAttempt = db.prepare(`
    SELECT delivery_id, attempt_id, sequence, issued_at, expires_at, state,
      receipt_json, unknown_receipt_json
    FROM bridge_delivery_attempts
    WHERE delivery_id = ? AND attempt_id = ?
  `)
  const readUsedAttemptId = db.prepare(`
    SELECT 1 FROM bridge_delivery_attempts WHERE delivery_id = ? AND attempt_id = ?
  `)
  const insertDelivery = db.prepare(`
    INSERT INTO bridge_deliveries (
      id, event_id, authorization_version, conversation_id, sender_ref,
      member_user_id, purpose, reply_context_ref, reply_context_expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const setDeliveryState = db.prepare('UPDATE bridge_deliveries SET state = ? WHERE id = ?')
  const setPendingCancelled = db.prepare(`
    UPDATE bridge_deliveries SET state = 'cancelled' WHERE id = ? AND state = 'pending'
  `)
  const consumePending = db.prepare(`
    UPDATE bridge_deliveries SET state = 'in_flight', attempt_count = ?
    WHERE id = ? AND state = 'pending' AND attempt_count = ?
  `)
  const insertAttempt = db.prepare(`
    INSERT INTO bridge_delivery_attempts (
      delivery_id, attempt_id, sequence, issued_at, expires_at, state
    ) VALUES (?, ?, ?, ?, ?, 'in_flight')
  `)
  const saveUnknownReceipt = db.prepare(`
    UPDATE bridge_delivery_attempts
    SET state = 'unknown', unknown_receipt_json = ?
    WHERE delivery_id = ? AND attempt_id = ? AND receipt_json IS NULL AND unknown_receipt_json IS NULL
  `)
  const saveFinalReceipt = db.prepare(`
    UPDATE bridge_delivery_attempts SET state = ?, receipt_json = ?
    WHERE delivery_id = ? AND attempt_id = ? AND receipt_json IS NULL
  `)

  function requireDelivery(key, deliveryId) {
    const row = readDelivery.get(deliveryId)
    if (!row || !isConnectionInScope(key, row.connection_id)) {
      throw notFound()
    }
    return row
  }

  function requireAttempt(deliveryId, attemptId) {
    const attempt = readAttempt.get(deliveryId, attemptId)
    if (!attempt) throw notFound()
    return attempt
  }

  function targetIsEligible(row, timestamp) {
    return isCurrentAuthorization(row)
      && contextIsUsable(row, timestamp)
      && resolveEligibleText(resolveReply, row) !== null
  }

  function retryAllowed(row, attempt) {
    if (row.state !== 'pending'
        || attempt.sequence !== row.attempt_count
        || attempt.sequence >= attemptLimit
        || attempt.state !== 'failed'
        || storedReceipt(attempt.receipt_json)?.outcome !== 'not_sent'
        || !isCurrentAuthorization(row)) {
      return false
    }
    return targetIsEligible(row, timestampNow(now))
  }

  function nextAfterNotSent(row) {
    if (row.state === 'cancelled') return { state: 'cancelled', retryAllowed: false }
    if (row.attempt_count >= attemptLimit) return { state: 'failed', retryAllowed: false }
    if (!isCurrentAuthorization(row)) return { state: 'failed', retryAllowed: false }
    const timestamp = timestampNow(now)
    if (!targetIsEligible(row, timestamp)) return { state: 'failed', retryAllowed: false }
    return { state: 'pending', retryAllowed: true }
  }

  return {
    enqueue({
      eventId,
      authorizationVersion,
      conversationId,
      senderRef,
      memberUserId,
      purpose,
      replyContextRef,
      replyContextExpiresAt,
    } = {}) {
      if (!db.isTransaction) throw new TypeError('投递记录须与入站事件在同一写事务中保存。')
      requiredText(eventId, 'eventId')
      if (!Number.isSafeInteger(authorizationVersion) || authorizationVersion < 1) {
        invalidInput('authorizationVersion 须为正整数。')
      }
      requiredText(conversationId, 'conversationId')
      requiredText(senderRef, 'senderRef')
      if (memberUserId !== null && memberUserId !== undefined) requiredText(memberUserId, 'memberUserId')
      if (!purposes.has(purpose)) invalidInput('purpose 无效。')
      requiredText(replyContextRef, 'replyContextRef')
      if (!Number.isSafeInteger(replyContextExpiresAt)) invalidInput('replyContextExpiresAt 须为毫秒时间戳。')

      const deliveryId = randomUUID()
      insertDelivery.run(
        deliveryId,
        eventId,
        authorizationVersion,
        conversationId,
        senderRef,
        memberUserId ?? null,
        purpose,
        replyContextRef,
        replyContextExpiresAt,
      )
      return deliveryId
    },

    consume(key, deliveryId, { authorizationVersion, attemptId } = {}) {
      if (!Number.isSafeInteger(authorizationVersion) || authorizationVersion < 1) {
        invalidInput('authorizationVersion 须为正整数。')
      }

      const result = inWriteTransaction(db, () => {
        const row = requireDelivery(key, deliveryId)
        requireCurrentAuthorization(row, authorizationVersion)
        if (row.state !== 'pending' || row.attempt_count >= attemptLimit
            || readUsedAttemptId.get(row.id, attemptId)) {
          return null
        }

        const issuedAt = timestampNow(now)
        if (!contextIsUsable(row, issuedAt)) {
          setPendingCancelled.run(row.id)
          return null
        }
        const text = resolveEligibleText(resolveReply, row)
        if (text === null) {
          setPendingCancelled.run(row.id)
          return null
        }

        const expiresAt = Math.min(issuedAt + permitLifetimeMs, row.reply_context_expires_at)
        const sequence = row.attempt_count + 1
        consumePending.run(sequence, row.id, row.attempt_count)
        insertAttempt.run(row.id, attemptId, sequence, issuedAt, expiresAt)
        return {
          attemptId,
          deliveryId: row.id,
          replyContextRef: row.reply_context_ref,
          expiresAt: formatTimestamp(expiresAt),
          text,
        }
      })

      if (!result) deliveryNotPending()
      return result
    },

    getAttempt(key, deliveryId, attemptId) {
      return readSnapshot(db, () => {
        const row = requireDelivery(key, deliveryId)
        const attempt = requireAttempt(row.id, attemptId)
        return {
          deliveryId: row.id,
          attemptId: attempt.attempt_id,
          state: attempt.state,
          retryAllowed: retryAllowed(row, attempt),
        }
      })
    },

    recordReceipt(key, deliveryId, attemptId, input) {
      const incoming = receiptInput(input)

      return inWriteTransaction(db, () => {
        const row = requireDelivery(key, deliveryId)
        const attempt = requireAttempt(row.id, attemptId)
        const previousFinal = attempt.receipt_json
        const previousUnknown = attempt.unknown_receipt_json
        if (incoming.json === previousFinal || incoming.json === previousUnknown) {
          return {
            deliveryId: row.id,
            state: row.state,
            retryAllowed: retryAllowed(row, attempt),
          }
        }
        if (previousFinal !== null) deliveryNotPending()

        const isConvergingUnknown = previousUnknown !== null
        if (isConvergingUnknown) {
          const prior = storedReceipt(previousUnknown)
          if (incoming.outcome === 'unknown'
              || incoming.observedAt < readTimestamp(prior.observedAt, 'observedAt')
              || attempt.state !== 'unknown' || !['unknown', 'cancelled'].includes(row.state)) {
            deliveryNotPending()
          }
        } else if (attempt.state !== 'in_flight' || row.state === 'accepted' || row.state === 'failed') {
          deliveryNotPending()
        }

        if (attempt.sequence !== row.attempt_count) deliveryNotPending()

        if (incoming.outcome === 'unknown') {
          saveUnknownReceipt.run(incoming.json, row.id, attemptId)
          if (row.state === 'in_flight') setDeliveryState.run('unknown', row.id)
          return { deliveryId: row.id, state: row.state === 'cancelled' ? 'cancelled' : 'unknown', retryAllowed: false }
        }

        let nextState = 'failed'
        let mayRetry = false
        if (incoming.outcome === 'accepted') nextState = 'accepted'
        else if (incoming.outcome === 'not_sent') {
          const retry = nextAfterNotSent(row)
          nextState = retry.state
          mayRetry = retry.retryAllowed
        }

        saveFinalReceipt.run(incoming.outcome === 'accepted' ? 'accepted' : 'failed', incoming.json, row.id, attemptId)
        setDeliveryState.run(nextState, row.id)
        return { deliveryId: row.id, state: nextState, retryAllowed: mayRetry }
      })
    },
  }
}

import { createHash, randomUUID } from 'node:crypto'
import { inWriteTransaction } from '../storage/sqlite.mjs'
import { createClearedSources } from '../storage/cleared-sources.mjs'
import { ApiError, checkVersion, forbidden, notFound } from '../access/problem.mjs'
import { getCandidateView, getItemView } from './item-view.mjs'
import { createHistoryReader, createHistoryWriter } from './history.mjs'
import { openTodoDueInRange, readableItemMessage } from './item-scope.mjs'
import { missingRelativeDateAnchor } from './source-time.mjs'
import { localDayRange } from '../../shared/time.mjs'
import { formatTimestamp, readTimestamp, submissionKey } from './validation.mjs'

const maxTextBytes = 16 * 1024
const messagesPerMinute = 30
const rateWindowMs = 60 * 1000
const sources = new Set(['web', 'wecom', 'wechat'])
const states = new Set(['queued', 'extracting', 'review_required', 'settled'])
const visibleInWorkspace = `m.workspace_id = ? AND ${readableItemMessage}`

function invalidInput(detail) {
  return new ApiError(422, 'INVALID_INPUT', detail)
}

export function validateMessageText(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new ApiError(422, 'TEXT_REQUIRED', '请输入要保存的消息文本。')
  }
  if (!text.isWellFormed()) throw invalidInput('原文须为有效的 Unicode 文本。')
  if (Buffer.byteLength(text, 'utf8') > maxTextBytes) {
    throw new ApiError(413, 'BODY_TOO_LARGE', '原文文本不能超过 16 KiB。')
  }
  return text
}

function validateSubmission(input = {}) {
  const text = validateMessageText(input?.text)
  const occurredAt = input.occurredAt == null ? null : readTimestamp(input.occurredAt, 'occurredAt')
  const requestHash = createHash('sha256')
    .update(JSON.stringify({ text, occurredAt }))
    .digest('hex')
  return { text, occurredAt, requestHash }
}

function snippet(text) {
  return [...text].slice(0, 120).join('')
}

export function createMessageSourceWriter(db, recordHistory = createHistoryWriter(db)) {
  const insertRaw = db.prepare(`
    INSERT INTO raw_messages (
      workspace_id, channel_id, connection_id, conversation_id, external_message_id,
      sender_id, occurred_at, original_text, received_at, attachment_state
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, channel_id, connection_id, conversation_id, external_message_id) DO NOTHING
  `)
  const insertMessage = db.prepare(`
    INSERT INTO messages (
      id, workspace_id, raw_id, owner_user_id, parse_time_zone,
      visibility, processing_state, review_reason, version
    ) VALUES (?, ?, ?, ?, ?, 'private', 'review_required', ?, 1)
  `)

  return function writeMessageSource({
    workspaceId, userId, channel, connectionId, conversationId, sourceMessageId, senderId,
    occurredAt, text, attachmentState = 'none', timeZone, timestamp,
  }, reviewReason = missingRelativeDateAnchor(text, occurredAt) ? 'AMBIGUOUS_TIME' : 'MODEL_DISABLED') {
    if (!db.isTransaction) throw new Error('原文、收件箱和历史须在同一事务写入。')
    if (!Number.isSafeInteger(timestamp)) throw new RangeError('收件时间无效')

    const raw = insertRaw.run(workspaceId, channel, connectionId, conversationId, sourceMessageId,
      senderId, occurredAt, text, timestamp, attachmentState)
    if (raw.changes !== 1) return null

    const messageId = randomUUID()
    const rawId = raw.lastInsertRowid
    insertMessage.run(messageId, workspaceId, rawId, userId, timeZone, reviewReason)
    recordHistory({ workspaceId, messageId, userId: channel === 'web' ? userId : null,
      action: 'message.received', version: 1, at: timestamp })
    return { messageId, rawId }
  }
}

export function createMessageService(db, { requireMember, paginate, now = Date.now } = {}) {
  if (typeof requireMember !== 'function' || typeof paginate !== 'function') {
    throw new TypeError('消息服务需要成员鉴权和游标分页函数。')
  }

  const getRawAndMessage = db.prepare(`
    SELECT m.id, m.workspace_id, m.raw_id, m.owner_user_id, m.parse_time_zone,
      m.visibility, m.processing_state, m.review_reason, m.version,
      r.channel_id, r.conversation_id, r.external_message_id, r.sender_id,
      r.occurred_at, r.original_text, r.received_at, r.attachment_state,
      CASE WHEN r.channel_id = 'web' THEN owner.username ELSE sm.display_label END AS sender_display_name,
      ca.label AS conversation_label, i.id AS item_id, i.title AS item_title
    FROM messages m
    JOIN raw_messages r ON r.workspace_id = m.workspace_id AND r.id = m.raw_id
    LEFT JOIN users owner ON owner.id = m.owner_user_id
    LEFT JOIN conversation_access ca ON r.channel_id <> 'web' AND ca.workspace_id = r.workspace_id
      AND ca.connection_id = r.connection_id AND ca.provider_conversation_id = r.conversation_id
    LEFT JOIN sender_mappings sm ON r.channel_id <> 'web' AND sm.workspace_id = r.workspace_id
      AND sm.connection_id = r.connection_id AND sm.provider_sender_id = r.sender_id
    LEFT JOIN items i ON i.workspace_id = m.workspace_id AND i.message_id = m.id
    WHERE m.workspace_id = ? AND m.id = ?
  `)
  const findSubmission = db.prepare(`
    SELECT request_hash, message_id FROM ingress_receipts
    WHERE workspace_id = ? AND owner_user_id = ? AND submission_id = ?
  `)
  const findReceiptMessage = db.prepare(`
    SELECT m.processing_state, r.received_at
    FROM messages m JOIN raw_messages r ON r.workspace_id = m.workspace_id AND r.id = m.raw_id
    WHERE m.workspace_id = ? AND m.id = ?
  `)
  const countRecent = db.prepare(`
    SELECT count(*) AS count, min(r.received_at) AS oldest
    FROM messages m JOIN raw_messages r ON r.workspace_id = m.workspace_id AND r.id = m.raw_id
    WHERE m.workspace_id = ? AND m.owner_user_id = ? AND r.received_at > ?
  `)
  const insertReceipt = db.prepare(`
    INSERT INTO ingress_receipts (workspace_id, owner_user_id, submission_id, request_hash, message_id)
    VALUES (?, ?, ?, ?, ?)
  `)
  const findSourceMessage = db.prepare(`
    SELECT m.id FROM raw_messages r JOIN messages m ON m.workspace_id = r.workspace_id AND m.raw_id = r.id
    WHERE r.workspace_id = ? AND r.channel_id = ? AND r.connection_id = ? AND r.conversation_id = ?
      AND r.external_message_id = ?
  `)
  const updateVisibility = db.prepare(`
    UPDATE messages SET visibility = ?, version = version + 1
    WHERE workspace_id = ? AND id = ? AND version = ?
  `)
  const revokeDisclosures = db.prepare(`
    UPDATE item_disclosures SET state = 'revoked', updated_at = ?, version = version + 1
    WHERE workspace_id = ? AND item_id = ? AND state = 'approved'
  `)
  const getOverview = db.prepare(`
    SELECT count(*) AS total_messages,
      count(*) FILTER (WHERE m.processing_state = 'review_required') AS awaiting_review,
      count(*) FILTER (WHERE i.kind = 'notification' AND s.read_at IS NULL) AS unread_notifications,
      count(*) FILTER (WHERE ${openTodoDueInRange}) AS today_todos
    FROM messages m
    LEFT JOIN items i ON i.workspace_id = m.workspace_id AND i.message_id = m.id
    LEFT JOIN item_user_states s ON s.workspace_id = i.workspace_id AND s.item_id = i.id AND s.user_id = ?
    WHERE ${visibleInWorkspace}
  `)
  const listHistory = createHistoryReader(db, paginate)
  const writeHistory = createHistoryWriter(db, { now })
  const writeMessageSource = createMessageSourceWriter(db, writeHistory)
  const clearedSources = createClearedSources(db)

  function requireVisible(userId, workspaceId, messageId, { permission, ownerOnly = false } = {}) {
    requireMember(userId, workspaceId)
    const message = getRawAndMessage.get(workspaceId, messageId)
    if (!message || (message.visibility !== 'workspace' && message.owner_user_id !== userId)) {
      throw notFound()
    }
    const isOwner = message.owner_user_id === userId
    if (ownerOnly && !isOwner) throw forbidden()
    if (permission && !isOwner) requireMember(userId, workspaceId, { permission })
    return message
  }

  function rowView(message, item = null) {
    const itemKind = item?.kind ?? message.item_kind ?? null
    let itemState = null
    if (itemKind === 'todo') itemState = item?.completionState ?? message.item_completion
    if (itemKind === 'notification') itemState = (item?.readAt ?? message.item_read_at) == null ? 'unread' : 'read'
    return {
      id: message.id,
      title: item?.title ?? message.item_title ?? null,
      snippet: snippet(message.original_text),
      source: message.channel_id,
      visibility: message.visibility,
      occurredAt: formatTimestamp(message.occurred_at),
      receivedAt: formatTimestamp(message.received_at),
      processingState: message.processing_state,
      itemId: item?.id ?? message.item_id ?? null,
      itemKind,
      itemState,
      version: message.version,
    }
  }

  function detailView(message, userId) {
    const item = getItemView(db, message.workspace_id, message.id, userId)
    const reviewReason = message.review_reason === 'MODEL_DISABLED' && missingRelativeDateAnchor(message.original_text, message.occurred_at)
      ? 'AMBIGUOUS_TIME' : message.review_reason
    return {
      ...rowView(message, item),
      text: message.original_text,
      ownerUserId: message.owner_user_id,
      sourceInfo: {
        channel: message.channel_id,
        occurredAt: formatTimestamp(message.occurred_at),
        receivedAt: formatTimestamp(message.received_at),
        parseTimeZone: message.parse_time_zone,
        senderDisplayName: message.sender_display_name ?? undefined,
        conversationLabel: message.conversation_label ?? undefined,
        submissionId: message.channel_id === 'web' && message.owner_user_id === userId
          ? message.external_message_id : undefined,
        attachmentState: message.attachment_state,
        platformLink: null,
      },
      reviewReason,
      candidate: getCandidateView(db, message.workspace_id, message.id),
      item,
    }
  }

  function receipt(messageId, receivedAt, processingState, duplicate) {
    return {
      messageId,
      receivedAt: formatTimestamp(receivedAt),
      processingState,
      duplicate,
    }
  }

  function recordHistory(entry) {
    return writeHistory({ ...entry, at: entry.at ?? now() })
  }

  function saveSource(source) {
    const { workspaceId, userId, timestamp } = source
    if (!Number.isSafeInteger(timestamp)) throw new RangeError('收件时间无效')
    const recent = countRecent.get(workspaceId, userId, timestamp - rateWindowMs)
    if (recent.count >= messagesPerMinute) {
      const retryAfter = Math.max(1, Math.ceil((recent.oldest + rateWindowMs - timestamp) / 1000))
      throw new ApiError(429, 'RATE_LIMITED', '提交过于频繁，请稍后重试。', { retryAfter, retryable: true })
    }

    return writeMessageSource(source)?.messageId ?? null
  }

  return {
    requireVisible,
    recordHistory,

    submit(userId, workspaceId, key, input) {
      const submissionId = submissionKey(key)
      const { text, occurredAt, requestHash } = validateSubmission(input)

      return inWriteTransaction(db, () => {
        const member = requireMember(userId, workspaceId)
        const prior = findSubmission.get(workspaceId, userId, submissionId)
        if (prior) {
          if (prior.request_hash !== requestHash) {
            throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '同一提交键已用于不同内容。')
          }
          const current = findReceiptMessage.get(workspaceId, prior.message_id)
          if (!current) throw new ApiError(409, 'SOURCE_CLEARED', '该提交对应的原文已清除，不能再次收件。')
          return receipt(prior.message_id, current.received_at, current.processing_state, true)
        }

        const timestamp = now()
        if (clearedSources.has('message', [workspaceId, 'web', 'web', userId, submissionId], timestamp)) {
          throw new ApiError(409, 'SOURCE_CLEARED', '该提交对应的原文已清除，不能再次收件。')
        }
        const messageId = saveSource({ workspaceId, userId, channel: 'web', connectionId: 'web', conversationId: userId,
          sourceMessageId: submissionId, senderId: userId, occurredAt, text, timestamp, timeZone: member.time_zone })
        if (!messageId) throw new ApiError(409, 'SOURCE_CONFLICT', '该网页来源键已关联到无法核对的原文。')
        insertReceipt.run(workspaceId, userId, submissionId, requestHash, messageId)
        return receipt(messageId, timestamp, 'review_required', false)
      })
    },

    storeChannelSource(source) {
      if (!db.isTransaction) throw new Error('渠道原文须与收件回执在同一事务写入。')
      const member = requireMember(source.userId, source.workspaceId)
      return saveSource({ ...source, timeZone: member.time_zone })
    },

    hasStoredMessage(workspaceId, messageId) {
      return Boolean(findReceiptMessage.get(workspaceId, messageId))
    },

    findSourceMessageId(workspaceId, channel, connectionId, conversationId, sourceMessageId) {
      return findSourceMessage.get(workspaceId, channel, connectionId, conversationId, sourceMessageId)?.id ?? null
    },

    list(userId, workspaceId, query = {}) {
      requireMember(userId, workspaceId)
      const source = query.source ?? null
      const state = query.state ?? null
      const search = query.q ?? null
      if (source !== null && !sources.has(source)) throw invalidInput('来源筛选值无效。')
      if (state !== null && !states.has(state)) throw invalidInput('处理状态筛选值无效。')
      if (search !== null && (typeof search !== 'string' || [...search].length > 100)) {
        throw invalidInput('搜索词不能超过 100 个字符。')
      }

      const paging = paginate(query, ['messages', userId, workspaceId, source, state, search])
      const conditions = [visibleInWorkspace]
      const parameters = [userId, workspaceId, userId]
      if (source !== null) {
        conditions.push('r.channel_id = ?')
        parameters.push(source)
      }
      if (state !== null) {
        conditions.push('m.processing_state = ?')
        parameters.push(state)
      }
      if (search !== null && search.length > 0) {
        conditions.push(`(
          instr(lower(r.original_text), lower(?)) > 0 OR instr(lower(i.title), lower(?)) > 0
          OR instr(CASE r.channel_id
            WHEN 'web' THEN '网页提交' WHEN 'wecom' THEN '企业微信' WHEN 'wechat' THEN '个人微信'
          END, ?) > 0
        )`)
        parameters.push(search, search, search)
      }
      if (paging.after) {
        conditions.push('(r.received_at, m.id) < (?, ?)')
        parameters.push(paging.after[0], paging.after[1])
      }
      const rows = db.prepare(`
        SELECT m.id, m.workspace_id, m.raw_id, m.owner_user_id, m.parse_time_zone,
          m.visibility, m.processing_state, m.review_reason, m.version,
          r.channel_id, r.occurred_at, r.original_text, r.received_at,
          i.id AS item_id, i.title AS item_title, i.kind AS item_kind,
          i.completion_state AS item_completion, s.read_at AS item_read_at
        FROM messages m JOIN raw_messages r
          ON r.workspace_id = m.workspace_id AND r.id = m.raw_id
        LEFT JOIN items i ON i.workspace_id = m.workspace_id AND i.message_id = m.id
        LEFT JOIN item_user_states s ON s.workspace_id = i.workspace_id AND s.item_id = i.id AND s.user_id = ?
        WHERE ${conditions.join(' AND ')}
        ORDER BY r.received_at DESC, m.id DESC LIMIT ?
      `).all(...parameters, paging.limit + 1)

      return paging.page(rows, row => [row.received_at, row.id], row => rowView(row))
    },

    overview(userId, workspaceId) {
      const member = requireMember(userId, workspaceId)
      const row = getOverview.get(...localDayRange(now(), member.time_zone), userId, workspaceId, userId)
      return { totalMessages: row.total_messages, awaitingReview: row.awaiting_review, todayTodos: row.today_todos, unreadNotifications: row.unread_notifications }
    },

    get(userId, workspaceId, messageId) {
      return detailView(requireVisible(userId, workspaceId, messageId), userId)
    },

    history(userId, workspaceId, messageId, query = {}) {
      requireVisible(userId, workspaceId, messageId)
      return listHistory({ workspaceId, messageId, userId, query })
    },

    changeVisibility(userId, workspaceId, messageId, { expectedVersion, visibility } = {}) {
      return inWriteTransaction(db, () => {
        const current = requireVisible(userId, workspaceId, messageId, { ownerOnly: true })
        if (visibility !== 'private' && visibility !== 'workspace') {
          throw invalidInput('可见范围须为 private 或 workspace。')
        }
        checkVersion(expectedVersion, current.version)
        if (visibility === current.visibility) return detailView(current, userId)

        const nextVersion = current.version + 1
        const at = now()
        updateVisibility.run(visibility, workspaceId, messageId, expectedVersion)
        if (visibility === 'private' && current.item_id) revokeDisclosures.run(at, workspaceId, current.item_id)
        recordHistory({
          workspaceId,
          messageId,
          userId,
          action: 'message.visibility_changed',
          changedFields: [{ field: 'visibility', before: current.visibility, after: visibility }],
          version: nextVersion,
          at,
        })
        return detailView(getRawAndMessage.get(workspaceId, messageId), userId)
      })
    },

    retryExtraction(userId, workspaceId, messageId, key, { expectedVersion } = {}) {
      return inWriteTransaction(db, () => {
        const message = requireVisible(userId, workspaceId, messageId, { permission: 'items:review' })
        checkVersion(expectedVersion, message.version)
        submissionKey(key)
        throw new ApiError(409, 'MODEL_DISABLED', '当前工作区未启用整理服务，原文仍可手工复核。')
      })
    },
  }
}

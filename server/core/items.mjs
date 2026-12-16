import { randomUUID } from 'node:crypto'
import { ApiError, checkVersion, notFound } from '../access/problem.mjs'
import { createExtractionQueue } from '../storage/extraction-queue.mjs'
import { inWriteTransaction } from '../storage/sqlite.mjs'
import { itemRevision, manualEvidence, preserveManualFields, validateOrganizerDraft } from './evidence.mjs'
import { applyItemChanges, changedFields, itemContent, readItemInput } from './item-input.mjs'
import { openTodoDueInRange, readableItemMessage } from './item-scope.mjs'
import { getItemView, itemViewFromRow } from './item-view.mjs'
import { localDayRange } from '../../shared/time.mjs'
import { formatTimestamp, readTimestamp } from './validation.mjs'

const itemKinds = new Set(['todo', 'notification', 'schedule'])
const sources = new Set(['web', 'wecom', 'wechat'])
const scheduleRangeLimit = 93 * 24 * 60 * 60 * 1000

function invalidInput(detail) {
  throw new ApiError(422, 'INVALID_INPUT', detail)
}

function scheduleTimestamp(value, field) {
  if (typeof value !== 'string' || !value.endsWith('Z')) {
    invalidInput(`${field} 须为 UTC 日期时间并以 Z 结尾。`)
  }
  return readTimestamp(value, field)
}

function snippet(text) {
  return [...text].slice(0, 120).join('')
}

function itemColumns(content, evidence) {
  const { kind, title, dueAt, startAt, endAt, ...fields } = content
  return [kind, title, JSON.stringify(fields), JSON.stringify(evidence),
    dueAt ? Date.parse(dueAt) : null, startAt ? Date.parse(startAt) : null, endAt ? Date.parse(endAt) : null]
}

export function createItemService(db, { messages, idempotentCreate, requireMember, paginate, now = Date.now }) {
  if (typeof requireMember !== 'function' || typeof paginate !== 'function') {
    throw new TypeError('事项服务需要工作区成员鉴权和游标分页函数。')
  }
  const messageForItem = db.prepare('SELECT message_id FROM items WHERE workspace_id = ? AND id = ?')
  const addItem = db.prepare(`
    INSERT INTO items (
      id, workspace_id, message_id, kind, title, fields_json, evidence_json,
      due_at, start_at, end_at, completion_state, confirmed_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const updateContent = db.prepare(`
    UPDATE items SET kind = ?, title = ?, fields_json = ?, evidence_json = ?, due_at = ?, start_at = ?, end_at = ?,
      completion_state = ?, updated_at = ?, version = version + 1, content_version = content_version + 1
    WHERE workspace_id = ? AND id = ?
  `)
  const setCompletion = db.prepare(`
    UPDATE items SET completion_state = ?, updated_at = ?, version = version + 1
    WHERE workspace_id = ? AND id = ?
  `)
  const setRead = db.prepare('INSERT INTO item_user_states (workspace_id, item_id, user_id, read_at) VALUES (?, ?, ?, ?)')
  const clearRead = db.prepare('DELETE FROM item_user_states WHERE workspace_id = ? AND item_id = ? AND user_id = ?')
  const clearItemReading = db.prepare('DELETE FROM item_user_states WHERE workspace_id = ? AND item_id = ?')
  const setProcessingState = db.prepare(`
    UPDATE messages SET processing_state = ?, review_reason = ?, version = version + 1
    WHERE workspace_id = ? AND id = ?
  `)
  const getCandidate = db.prepare('SELECT * FROM item_candidates WHERE workspace_id = ? AND message_id = ?')
  const clearCandidate = db.prepare('DELETE FROM item_candidates WHERE workspace_id = ? AND message_id = ?')
  const storeCandidate = db.prepare(`
    INSERT INTO item_candidates (id, workspace_id, message_id, item_json, evidence_json, reasons_json, base_content_version)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const extractionMessage = db.prepare(`
    SELECT m.id, m.version, m.parse_time_zone, m.processing_state, r.original_text, r.occurred_at
    FROM messages m JOIN raw_messages r ON r.workspace_id = m.workspace_id AND r.id = m.raw_id
    WHERE m.workspace_id = ? AND m.raw_id = ?
  `)
  const queue = createExtractionQueue(db)
  const cancelJobs = db.prepare(`
    UPDATE extraction_jobs SET state = 'canceled', lease_token = NULL, lease_expires_at = NULL
    WHERE workspace_id = ? AND raw_id = ? AND state IN ('queued', 'running')
  `)
  const activeAssignee = db.prepare(`
    SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.workspace_id = ? AND m.user_id = ? AND m.status = 'active' AND u.status = 'active'
  `)

  function findItemMessage(userId, workspaceId, itemId, permission) {
    const reference = messageForItem.get(workspaceId, itemId)
    if (!reference) throw notFound()
    return messages.requireVisible(userId, workspaceId, reference.message_id, { permission })
  }

  function findAccessibleItem(userId, workspaceId, itemId, permission) {
    const { id } = findItemMessage(userId, workspaceId, itemId, permission)
    return getItemView(db, workspaceId, id, userId)
  }

  function validateAssignee(workspaceId, content, before) {
    const assigneeId = content.assignee?.userId
    if (assigneeId && assigneeId !== before?.assignee?.userId && !activeAssignee.get(workspaceId, assigneeId)) {
      throw new ApiError(422, 'INVALID_INPUT', '负责人须为当前工作区的有效成员。')
    }
  }

  function revise(workspaceId, prior, content, evidence, at) {
    if (prior.kind === 'notification' && content.kind !== 'notification') clearItemReading.run(workspaceId, prior.id)
    const completion = content.kind === 'todo' ? prior.completionState ?? 'open' : null
    updateContent.run(...itemColumns(content, evidence), completion, at, workspaceId, prior.id)
  }

  function confirmNewItem(workspaceId, messageId, content, evidence, at) {
    const itemId = randomUUID()
    addItem.run(itemId, workspaceId, messageId, ...itemColumns(content, evidence),
      content.kind === 'todo' ? 'open' : null, at, at)
    return itemId
  }

  return {
    get: findAccessibleItem,

    list(userId, workspaceId, query = {}) {
      const member = requireMember(userId, workspaceId)
      const kind = query.kind
      if (!itemKinds.has(kind)) invalidInput('kind 须为 todo、notification 或 schedule。')

      const state = query.state ?? null
      if (state !== null) {
        const validState = kind === 'todo'
          ? ['open', 'done', 'today'].includes(state)
          : kind === 'notification' ? ['unread', 'read'].includes(state) : false
        if (!validState) invalidInput('state 与事项类别不匹配。')
      }

      let from = null
      let to = null
      if (kind === 'schedule') {
        if (query.from === undefined || query.to === undefined) invalidInput('schedule 查询须提供 from 和 to。')
        from = scheduleTimestamp(query.from, 'from')
        to = scheduleTimestamp(query.to, 'to')
        if (to <= from || to - from > scheduleRangeLimit) {
          invalidInput('日程查询区间须为递增范围且不超过 93 天。')
        }
      } else if (query.from !== undefined || query.to !== undefined) {
        invalidInput('from 和 to 仅适用于 schedule 查询。')
      }

      const search = query.q ?? null
      if (search !== null && (typeof search !== 'string' || [...search].length > 100)) {
        invalidInput('搜索词不能超过 100 个字符。')
      }
      const source = query.source ?? null
      if (source !== null && !sources.has(source)) invalidInput('来源筛选值无效。')

      const timestamp = now()
      const todayRange = kind === 'todo' && state === 'today'
        ? localDayRange(timestamp, member.time_zone)
        : null
      const scope = ['items', userId, workspaceId, kind, state, from, to, search, source,
        todayRange ? [member.time_zone, ...todayRange] : null]
      const page = paginate(query, scope)
      const conditions = [
        'i.workspace_id = ?',
        'i.kind = ?',
        readableItemMessage,
      ]
      const parameters = [workspaceId, kind, userId]

      if (kind === 'todo' && state !== null && state !== 'today') {
        conditions.push('i.completion_state = ?')
        parameters.push(state)
      }
      if (todayRange) {
        conditions.push(openTodoDueInRange)
        parameters.push(...todayRange)
      }
      if (kind === 'notification' && state !== null) {
        conditions.push(state === 'unread' ? 's.read_at IS NULL' : 's.read_at IS NOT NULL')
      }
      if (kind === 'schedule') {
        conditions.push(`i.start_at < ? AND (
          i.end_at > i.start_at AND i.end_at > ? OR
          (i.end_at IS NULL OR i.end_at = i.start_at) AND i.start_at >= ?
        )`)
        parameters.push(to, from, from)
      }
      if (source !== null) {
        conditions.push('r.channel_id = ?')
        parameters.push(source)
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

      const after = page.after
      if (after) {
        if (kind === 'todo') {
          if (after[0] === null) {
            conditions.push('(i.due_at IS NULL AND i.id > ?)')
            parameters.push(after[1])
          } else {
            conditions.push('(i.due_at > ? OR (i.due_at = ? AND i.id > ?) OR i.due_at IS NULL)')
            parameters.push(after[0], after[0], after[1])
          }
        } else if (kind === 'notification') {
          conditions.push('(i.confirmed_at < ? OR (i.confirmed_at = ? AND i.id < ?))')
          parameters.push(after[0], after[0], after[1])
        } else {
          conditions.push('(i.start_at > ? OR (i.start_at = ? AND i.id > ?))')
          parameters.push(after[0], after[0], after[1])
        }
      }

      const order = kind === 'todo'
        ? 'i.due_at IS NULL ASC, i.due_at ASC, i.id ASC'
        : kind === 'notification' ? 'i.confirmed_at DESC, i.id DESC' : 'i.start_at ASC, i.id ASC'
      const rows = db.prepare(`
        SELECT i.*, s.read_at, r.channel_id, r.original_text, r.received_at, m.owner_user_id
        FROM items i
        JOIN messages m ON m.workspace_id = i.workspace_id AND m.id = i.message_id
        JOIN raw_messages r ON r.workspace_id = m.workspace_id AND r.id = m.raw_id
        LEFT JOIN item_user_states s
          ON s.workspace_id = i.workspace_id AND s.item_id = i.id AND s.user_id = ?
        WHERE ${conditions.join(' AND ')}
        ORDER BY ${order}
        LIMIT ?
      `).all(userId, ...parameters, page.limit + 1)

      return page.page(rows, row => kind === 'todo'
        ? [row.due_at, row.id]
        : kind === 'notification' ? [row.confirmed_at, row.id] : [row.start_at, row.id], row => ({
        ...itemViewFromRow(row),
        source: row.channel_id,
        snippet: snippet(row.original_text),
        receivedAt: formatTimestamp(row.received_at),
        ownerUserId: row.owner_user_id,
      }))
    },

    review(userId, workspaceId, messageId, key, { decision, item, expectedVersion, expectedItemVersion, candidateId }) {
      return inWriteTransaction(db, () => {
        const message = messages.requireVisible(userId, workspaceId, messageId, { permission: 'items:review' })
        if (decision !== 'manual' && decision !== 'apply_candidate') {
          throw new ApiError(422, 'INVALID_INPUT', '复核操作无效。')
        }
        const manualContent = decision === 'manual' ? readItemInput(item) : null
        let statusCode = 200
        const replay = idempotentCreate({
          userId, workspaceScope: workspaceId, operation: `message.review:${messageId}`, key,
          body: { decision, content: manualContent, expectedVersion, expectedItemVersion: expectedItemVersion ?? null, candidateId },
          create() {
            const prior = getItemView(db, workspaceId, messageId, userId)
            const candidate = getCandidate.get(workspaceId, messageId)
            if (decision === 'apply_candidate' && (!candidate || candidate.id !== candidateId
                || candidate.base_content_version !== (prior?.contentVersion ?? null))) {
              throw new ApiError(409, 'CANDIDATE_STALE', '当前候选已变更，请重新读取原文。')
            }
            checkVersion(expectedVersion, message.version)
            checkVersion(expectedItemVersion ?? null, prior?.version ?? null)
            const previousContent = itemContent(prior)
            let content = manualContent
            if (decision === 'apply_candidate') {
              if (!candidate.item_json || JSON.parse(candidate.reasons_json).length) {
                invalidInput('当前候选的关键字段仍需人工复核。')
              }
              content = JSON.parse(candidate.item_json)
            }
            validateAssignee(workspaceId, content, previousContent)
            const fields = changedFields(previousContent, content)
            const evidence = decision === 'apply_candidate' ? JSON.parse(candidate.evidence_json) : manualEvidence(prior, content, fields, message)
            const changes = itemRevision(prior, content, evidence, fields)
            const contentChanged = fields.length > 0
            const at = now()
            let itemId = prior?.id

            if (!prior) {
              itemId = confirmNewItem(workspaceId, messageId, content, evidence, at)
              statusCode = 201
            } else if (contentChanged) {
              revise(workspaceId, prior, content, evidence, at)
            }

            const stateChanged = message.processing_state !== 'settled' || message.review_reason !== null || Boolean(candidate)
            if (stateChanged) {
              setProcessingState.run('settled', null, workspaceId, messageId)
              if (message.processing_state !== 'settled') {
                changes.push({ field: 'processingState', before: message.processing_state, after: 'settled' })
              }
            }
            if (candidate) clearCandidate.run(workspaceId, messageId)
            cancelJobs.run(workspaceId, message.raw_id)
            if (contentChanged || stateChanged) {
              let action = decision === 'apply_candidate' ? 'candidate_applied' : 'manual_review'
              if (candidate && !contentChanged && decision === 'manual') action = 'candidate_discarded'
              const version = prior ? prior.version + Number(contentChanged) : 1
              messages.recordHistory({ workspaceId, messageId, userId, action, changedFields: changes, version, at })
            }
            return itemId
          },
          read(itemId) { return findAccessibleItem(userId, workspaceId, itemId) },
        })
        return { view: replay.view, statusCode }
      })
    },

    recordExtraction(lease, expectedMessageVersion, draft) {
      return inWriteTransaction(db, () => {
        const { workspaceId, rawId } = lease
        const message = extractionMessage.get(workspaceId, rawId)
        if (!message) throw notFound()
        checkVersion(expectedMessageVersion, message.version)
        const messageId = message.id
        const prior = getItemView(db, workspaceId, messageId, null)
        const { item, evidence, reasons } = preserveManualFields(validateOrganizerDraft(draft, message), prior, message)
        const needsReview = reasons.length > 0 || Boolean(prior && changedFields(itemContent(prior), item).length)
        const at = now()
        if (!queue.finish(lease, needsReview ? 'review_required' : 'completed', at)) {
          throw new ApiError(409, 'CANDIDATE_STALE', '整理任务租约已失效。')
        }

        clearCandidate.run(workspaceId, messageId)
        const processingState = needsReview ? 'review_required' : 'settled'
        let candidateId = null
        let itemId = prior?.id ?? null
        let changes = []
        if (needsReview) {
          if (item || evidence.length) {
            candidateId = randomUUID()
            storeCandidate.run(candidateId, workspaceId, messageId, item ? JSON.stringify(item) : null,
              JSON.stringify(evidence), JSON.stringify(reasons), prior?.contentVersion ?? null)
          }
        } else if (!prior) {
          itemId = confirmNewItem(workspaceId, messageId, item, evidence, at)
          changes = itemRevision(null, item, evidence)
        }

        const reason = reasons.includes('AMBIGUOUS_TIME') ? 'AMBIGUOUS_TIME' : reasons[0]
        setProcessingState.run(processingState, needsReview ? reason ?? 'CANDIDATE_CHANGED' : null, workspaceId, messageId)
        if (message.processing_state !== processingState) {
          changes.push({ field: 'processingState', before: message.processing_state, after: processingState })
        }
        messages.recordHistory({
          workspaceId, messageId, action: needsReview && reasons.length ? 'extraction.failed' : 'extraction.completed',
          changedFields: changes, version: message.version + 1, at,
        })
        return { messageId, itemId, candidateId, processingState }
      })
    },

    change(userId, workspaceId, itemId, { expectedVersion, changes }) {
      return inWriteTransaction(db, () => {
        const message = findItemMessage(userId, workspaceId, itemId, 'items:review')
        const prior = getItemView(db, workspaceId, message.id, userId)
        checkVersion(expectedVersion, prior.version)
        const oldContent = itemContent(prior)
        const content = applyItemChanges(oldContent, changes)
        validateAssignee(workspaceId, content, oldContent)
        const fields = changedFields(oldContent, content)
        if (!fields.length) return prior
        const evidence = manualEvidence(prior, content, fields, message)
        const at = now()
        revise(workspaceId, prior, content, evidence, at)
        if (clearCandidate.run(workspaceId, prior.messageId).changes) {
          setProcessingState.run('settled', null, workspaceId, prior.messageId)
        }
        messages.recordHistory({
          workspaceId, messageId: prior.messageId, userId, action: 'item_updated',
          changedFields: itemRevision(prior, content, evidence, fields), version: prior.version + 1, at,
        })
        return getItemView(db, workspaceId, prior.messageId, userId)
      })
    },

    complete(userId, workspaceId, itemId, { expectedVersion, state }) {
      return inWriteTransaction(db, () => {
        const prior = findAccessibleItem(userId, workspaceId, itemId, 'items:process')
        if (prior.kind !== 'todo') throw new ApiError(422, 'INVALID_INPUT', '当前事项没有待办处理状态。')
        checkVersion(expectedVersion, prior.version)
        if (state === prior.completionState) return prior
        const at = now()
        setCompletion.run(state, at, workspaceId, itemId)
        messages.recordHistory({
          workspaceId, messageId: prior.messageId, userId, action: 'completion_changed', version: prior.version + 1, at,
          changedFields: [{ field: 'completionState', before: prior.completionState, after: state }],
        })
        return getItemView(db, workspaceId, prior.messageId, userId)
      })
    },

    markReading(userId, workspaceId, itemId, { read }) {
      return inWriteTransaction(db, () => {
        const prior = findAccessibleItem(userId, workspaceId, itemId)
        if (prior.kind !== 'notification') throw new ApiError(422, 'INVALID_INPUT', '当前事项没有阅读状态。')
        if (read === (prior.readAt !== null)) return { itemId, readAt: prior.readAt }
        const at = now()
        if (read) setRead.run(workspaceId, itemId, userId, at)
        else clearRead.run(workspaceId, itemId, userId)
        const readAt = read ? formatTimestamp(at) : null
        messages.recordHistory({
          workspaceId, messageId: prior.messageId, userId, privateUserId: userId,
          action: 'reading_changed', version: prior.version, at,
          changedFields: [{ field: 'readAt', before: prior.readAt, after: readAt }],
        })
        return { itemId, readAt }
      })
    },
  }
}

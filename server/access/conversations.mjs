import { randomUUID } from 'node:crypto'
import { inWriteTransaction } from '../storage/sqlite.mjs'
import { ApiError, checkVersion, notFound } from './problem.mjs'
import { formatTimestamp, readTimestamp } from '../core/validation.mjs'

const connectionPath = `
  SELECT id, workspace_id, channel, status, provider_account_id,
    capabilities_json, version, authorization_version, updated_at
  FROM connections
`

const conversationColumns = `
  SELECT id, workspace_id, connection_id, provider_conversation_id, type,
    label, verified_at, allow_intake, allow_query, allow_reply, version
  FROM conversation_access
`

const senderColumns = `
  SELECT sender_ref, workspace_id, connection_id, provider_sender_id,
    display_label, verified_at, member_user_id, version
  FROM sender_mappings
`

const capabilityStates = new Set(['available', 'conditional'])
const conversationTypes = new Set(['direct', 'group'])
const recordFields = {
  conversation: new Set(['providerConversationId', 'type', 'displayName', 'verifiedAt']),
  sender: new Set(['providerSenderId', 'displayName', 'verifiedAt']),
}

function invalidInput(detail) {
  throw new ApiError(422, 'INVALID_INPUT', detail)
}

function requirePositiveVersion(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) invalidInput(`${field} 须为正整数。`)
}

function normalizeProviderId(value, field) {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() || value.includes('\0') || [...value].length > 256) {
    invalidInput(`${field} 须包含 1 至 256 个字符。`)
  }
  return value
}

function normalizeDisplayName(value, field) {
  if (typeof value !== 'string') invalidInput(`${field} 须为文本。`)
  const result = value.trim()
  if (!result || !result.isWellFormed() || result.includes('\0') || [...result].length > 80) {
    invalidInput(`${field} 须包含 1 至 80 个字符。`)
  }
  return result
}

function normalizeVerifiedAt(value) {
  return readTimestamp(value, 'verifiedAt')
}

function normalizeReferenceList(value, kind) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 50) {
    invalidInput(`${kind === 'conversation' ? 'conversations' : 'senders'} 须为最多 50 项的数组。`)
  }

  const seen = new Set()
  return value.map(reference => {
    if (!reference || typeof reference !== 'object' || Array.isArray(reference)
        || Object.keys(reference).some(key => !recordFields[kind].has(key))) {
      invalidInput('已核验来源引用格式无效。')
    }

    const providerId = normalizeProviderId(
      kind === 'conversation' ? reference.providerConversationId : reference.providerSenderId,
      kind === 'conversation' ? 'providerConversationId' : 'providerSenderId',
    )
    if (seen.has(providerId)) invalidInput('同一份已核验报告不能重复包含相同的平台标识。')
    seen.add(providerId)

    const displayName = normalizeDisplayName(reference.displayName, 'displayName')
    const verifiedAt = normalizeVerifiedAt(reference.verifiedAt)
    if (kind === 'conversation') {
      if (!conversationTypes.has(reference.type)) invalidInput('会话 type 须为 direct 或 group。')
      return { providerId, type: reference.type, displayName, verifiedAt }
    }
    return { providerId, displayName, verifiedAt }
  })
}

function conversationView(row) {
  return {
    id: row.id,
    type: row.type,
    label: row.label,
    allowIntake: row.allow_intake === 1,
    allowQuery: row.allow_query === 1,
    allowReply: row.allow_reply === 1,
    version: row.version,
  }
}

function senderView(row) {
  return {
    senderRef: row.sender_ref,
    displayLabel: row.display_label,
    memberUserId: row.member_user_id,
    verifiedAt: formatTimestamp(row.verified_at),
    version: row.version,
  }
}

function requireBoundConnection(db, workspaceId, connectionId) {
  const row = db.prepare(`${connectionPath} WHERE id = ? AND workspace_id = ?`)
    .get(connectionId, workspaceId)
  if (!row) throw notFound()
  return row
}

function activeCapability(capabilities, name) {
  return capabilityStates.has(capabilities?.[name])
}

function activeBinding(status, providerAccountId) {
  return Boolean(providerAccountId) && ['disabled', 'enabled'].includes(status)
}

function currentVersionConflict(db, connectionId) {
  const current = db.prepare(`${connectionPath} WHERE id = ?`).get(connectionId)
  if (!current) throw notFound()
  throw new ApiError(409, 'VERSION_CONFLICT', '连接授权已更新，请重新读取。', {
    currentVersion: current.version,
  })
}

function bumpConnectionAuthorization(db, connectionId, expectedVersion, timestamp) {
  const updated = db.prepare(`
    UPDATE connections
    SET version = version + 1, authorization_version = authorization_version + 1, updated_at = ?
    WHERE id = ? AND version = ?
  `).run(timestamp, connectionId, expectedVersion)
  if (updated.changes !== 1) currentVersionConflict(db, connectionId)
}

export function createConversationService(db, {
  requireMember,
  paginate,
  recordAudit,
  now = Date.now,
}) {
  if (typeof requireMember !== 'function'
      || typeof paginate !== 'function'
      || typeof recordAudit !== 'function'
      || typeof now !== 'function') {
    throw new TypeError('会话服务依赖项不完整。')
  }

  return {
    listConversations(userId, workspaceId, connectionId, query = {}) {
      requireMember(userId, workspaceId, { permission: 'connections:manage' })
      requireBoundConnection(db, workspaceId, connectionId)
      const page = paginate(query, ['conversations', userId, workspaceId, connectionId])
      const afterClause = page.after ? 'AND (label COLLATE NOCASE, id) > (?, ?)' : ''
      const parameters = page.after
        ? [workspaceId, connectionId, page.after[0], page.after[1], page.limit + 1]
        : [workspaceId, connectionId, page.limit + 1]
      const rows = db.prepare(`
        ${conversationColumns}
        WHERE workspace_id = ? AND connection_id = ? ${afterClause}
        ORDER BY label COLLATE NOCASE, id
        LIMIT ?
      `).all(...parameters)
      return page.page(rows, row => [row.label, row.id], conversationView)
    },

    putConversation(userId, workspaceId, connectionId, conversationId, {
      expectedVersion,
      allowIntake,
      allowQuery,
      allowReply,
    } = {}) {
      requirePositiveVersion(expectedVersion, 'expectedVersion')
      if ([allowIntake, allowQuery, allowReply].some(value => typeof value !== 'boolean')) {
        invalidInput('allowIntake、allowQuery 和 allowReply 须为布尔值。')
      }
      if (allowQuery && !allowReply) invalidInput('开启查询须同时允许回复。')

      return inWriteTransaction(db, () => {
        requireMember(userId, workspaceId, { permission: 'connections:manage' })
        const connection = requireBoundConnection(db, workspaceId, connectionId)
        const row = db.prepare(`${conversationColumns} WHERE workspace_id = ? AND connection_id = ? AND id = ?`)
          .get(workspaceId, connectionId, conversationId)
        if (!row) throw notFound()
        checkVersion(expectedVersion, row.version)

        const group = row.type === 'group'
        if (group && connection.channel !== 'wecom') invalidInput('仅支持为企微群配置会话权限。')
        const capabilities = JSON.parse(connection.capabilities_json)
        if (allowQuery && (!activeCapability(capabilities, 'query') || !activeCapability(capabilities, 'reply'))) {
          throw new ApiError(409, 'CAPABILITY_UNAVAILABLE', '开启查询须先核验连接的查询和回复能力。')
        }
        const changed = row.allow_intake !== Number(allowIntake)
          || row.allow_query !== Number(allowQuery)
          || row.allow_reply !== Number(allowReply)
        if (!changed) return conversationView(row)

        const timestamp = now()
        const updated = db.prepare(`
          UPDATE conversation_access
          SET allow_intake = ?, allow_query = ?, allow_reply = ?, version = version + 1
          WHERE workspace_id = ? AND connection_id = ? AND id = ? AND version = ?
        `).run(
          Number(allowIntake), Number(allowQuery), Number(allowReply),
          workspaceId, connectionId, conversationId, expectedVersion,
        )
        if (updated.changes !== 1) {
          const current = db.prepare(`${conversationColumns} WHERE workspace_id = ? AND connection_id = ? AND id = ?`)
            .get(workspaceId, connectionId, conversationId)
          checkVersion(expectedVersion, current?.version ?? null)
          throw notFound()
        }
        bumpConnectionAuthorization(db, connectionId, connection.version, timestamp)
        recordAudit({
          workspaceId,
          actorUserId: userId,
          action: 'conversation.access_updated',
          subjectId: conversationId,
          details: { allowIntake, allowQuery, allowReply },
        })
        const current = db.prepare(`${conversationColumns} WHERE workspace_id = ? AND connection_id = ? AND id = ?`)
          .get(workspaceId, connectionId, conversationId)
        return conversationView(current)
      })
    },

    listSenders(userId, workspaceId, connectionId, query = {}) {
      requireMember(userId, workspaceId, { permission: 'connections:manage' })
      requireBoundConnection(db, workspaceId, connectionId)
      const page = paginate(query, ['senders', userId, workspaceId, connectionId])
      const afterClause = page.after ? 'AND (display_label COLLATE NOCASE, sender_ref) > (?, ?)' : ''
      const parameters = page.after
        ? [workspaceId, connectionId, page.after[0], page.after[1], page.limit + 1]
        : [workspaceId, connectionId, page.limit + 1]
      const rows = db.prepare(`
        ${senderColumns}
        WHERE workspace_id = ? AND connection_id = ? ${afterClause}
        ORDER BY display_label COLLATE NOCASE, sender_ref
        LIMIT ?
      `).all(...parameters)
      return page.page(rows, row => [row.display_label, row.sender_ref], senderView)
    },

    putSender(userId, workspaceId, connectionId, senderRef, { expectedVersion, memberUserId } = {}) {
      requirePositiveVersion(expectedVersion, 'expectedVersion')
      if (memberUserId !== null && (typeof memberUserId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(memberUserId))) {
        invalidInput('memberUserId 须为有效成员 ID 或 null。')
      }

      return inWriteTransaction(db, () => {
        requireMember(userId, workspaceId, { permission: 'connections:manage' })
        const connection = requireBoundConnection(db, workspaceId, connectionId)
        const row = db.prepare(`${senderColumns} WHERE workspace_id = ? AND connection_id = ? AND sender_ref = ?`)
          .get(workspaceId, connectionId, senderRef)
        if (!row) throw notFound()
        checkVersion(expectedVersion, row.version)

        if (memberUserId !== null) {
          const activeMember = db.prepare(`
            SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
            WHERE m.workspace_id = ? AND m.user_id = ? AND m.status = 'active' AND u.status = 'active'
          `).get(workspaceId, memberUserId)
          if (!activeMember) invalidInput('memberUserId 须为当前工作区的有效成员。')
        }
        if (row.member_user_id === memberUserId) return senderView(row)

        const updated = db.prepare(`
          UPDATE sender_mappings
          SET member_user_id = ?, version = version + 1
          WHERE workspace_id = ? AND connection_id = ? AND sender_ref = ? AND version = ?
        `).run(memberUserId, workspaceId, connectionId, senderRef, expectedVersion)
        if (updated.changes !== 1) {
          const current = db.prepare(`${senderColumns} WHERE workspace_id = ? AND connection_id = ? AND sender_ref = ?`)
            .get(workspaceId, connectionId, senderRef)
          checkVersion(expectedVersion, current?.version ?? null)
          throw notFound()
        }
        const timestamp = now()
        bumpConnectionAuthorization(db, connectionId, connection.version, timestamp)
        recordAudit({
          workspaceId,
          actorUserId: userId,
          action: 'conversation.sender_mapping_updated',
          subjectId: senderRef,
          details: { memberUserId },
        })
        const current = db.prepare(`${senderColumns} WHERE workspace_id = ? AND connection_id = ? AND sender_ref = ?`)
          .get(workspaceId, connectionId, senderRef)
        return senderView(current)
      })
    },

    recordVerifiedReferences(connectionId, {
      authorizationVersion,
      providerAccountId,
      conversations = [],
      senders = [],
    } = {}) {
      requirePositiveVersion(authorizationVersion, 'authorizationVersion')
      const accountId = normalizeProviderId(providerAccountId, 'providerAccountId')
      const verifiedConversations = normalizeReferenceList(conversations, 'conversation')
      const verifiedSenders = normalizeReferenceList(senders, 'sender')

      const recordReferences = () => {
        const connection = db.prepare(`${connectionPath} WHERE id = ?`).get(connectionId)
        if (!connection) throw notFound()
        if (connection.authorization_version !== authorizationVersion
            || connection.provider_account_id !== accountId
            || ['revoking', 'revoked'].includes(connection.status)) {
          throw new ApiError(409, 'AUTHORIZATION_CHANGED', '连接授权已变更，拒绝旧来源报告。')
        }
        if (connection.channel !== 'wecom' && verifiedConversations.some(reference => reference.type === 'group')) {
          invalidInput('群会话只支持企微来源。')
        }

        const findConversation = db.prepare(`
          ${conversationColumns}
          WHERE workspace_id = ? AND connection_id = ? AND provider_conversation_id = ?
        `)
        const findSender = db.prepare(`
          ${senderColumns}
          WHERE workspace_id = ? AND connection_id = ? AND provider_sender_id = ?
        `)
        for (const reference of verifiedConversations) {
          const existing = findConversation.get(connection.workspace_id, connectionId, reference.providerId)
          if (existing && existing.type !== reference.type) {
            throw new ApiError(409, 'AUTHORIZATION_CHANGED', '已核验会话类型发生变化，拒绝继承旧权限。')
          }
        }

        const insertConversation = db.prepare(`
          INSERT INTO conversation_access (
            id, workspace_id, connection_id, provider_conversation_id, type,
            label, verified_at, allow_intake, allow_query, allow_reply, version
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1)
        `)
        const refreshConversation = db.prepare(`
          UPDATE conversation_access
          SET label = ?, verified_at = ?, version = version + CASE WHEN label <> ? THEN 1 ELSE 0 END
          WHERE workspace_id = ? AND connection_id = ? AND id = ? AND verified_at <= ?
        `)
        for (const reference of verifiedConversations) {
          const existing = findConversation.get(connection.workspace_id, connectionId, reference.providerId)
          if (existing) {
            refreshConversation.run(
              reference.displayName, reference.verifiedAt, reference.displayName,
              connection.workspace_id, connectionId, existing.id, reference.verifiedAt,
            )
          } else {
            insertConversation.run(
              randomUUID(), connection.workspace_id, connectionId, reference.providerId,
              reference.type, reference.displayName, reference.verifiedAt,
            )
          }
        }

        const insertSender = db.prepare(`
          INSERT INTO sender_mappings (
            sender_ref, workspace_id, connection_id, provider_sender_id,
            display_label, verified_at, member_user_id, version
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, 1)
        `)
        const refreshSender = db.prepare(`
          UPDATE sender_mappings
          SET display_label = ?, verified_at = ?, version = version + CASE WHEN display_label <> ? OR verified_at <> ? THEN 1 ELSE 0 END
          WHERE workspace_id = ? AND connection_id = ? AND sender_ref = ? AND verified_at <= ?
        `)
        for (const reference of verifiedSenders) {
          const existing = findSender.get(connection.workspace_id, connectionId, reference.providerId)
          if (existing) {
            refreshSender.run(
              reference.displayName, reference.verifiedAt, reference.displayName, reference.verifiedAt,
              connection.workspace_id, connectionId, existing.sender_ref, reference.verifiedAt,
            )
          } else {
            insertSender.run(
              randomUUID(), connection.workspace_id, connectionId, reference.providerId,
              reference.displayName, reference.verifiedAt,
            )
          }
        }

        if (verifiedConversations.length || verifiedSenders.length) {
          recordAudit({
            workspaceId: connection.workspace_id,
            actorUserId: null,
            action: 'connection.references_verified',
            subjectId: connectionId,
            details: {
              conversationCount: verifiedConversations.length,
              senderCount: verifiedSenders.length,
            },
          })
        }
        return {
          connectionId,
          conversationCount: verifiedConversations.length,
          senderCount: verifiedSenders.length,
        }
      }
      return db.isTransaction ? recordReferences() : inWriteTransaction(db, recordReferences)
    },

    queryAccess({
      connectionId,
      authorizationVersion,
      providerAccountId,
      providerConversationId,
      providerSenderId,
      conversationType,
      mentionsBot,
    } = {}) {
      if (!connectionId || !Number.isSafeInteger(authorizationVersion) || authorizationVersion < 1
          || typeof providerAccountId !== 'string'
          || typeof providerConversationId !== 'string'
          || typeof providerSenderId !== 'string'
          || !conversationTypes.has(conversationType)
          || typeof mentionsBot !== 'boolean') return null

      const row = db.prepare(`
        SELECT co.workspace_id, co.channel, co.status, co.provider_account_id,
          co.authorization_version, co.capabilities_json,
          ca.id AS conversation_id, ca.type, ca.allow_intake, ca.allow_query, ca.allow_reply,
          w.time_zone,
          CASE WHEN m.status = 'active' AND u.status = 'active' THEN sm.member_user_id ELSE NULL END AS user_id
        FROM connections co
        JOIN workspaces w ON w.id = co.workspace_id
        JOIN conversation_access ca
          ON ca.workspace_id = co.workspace_id AND ca.connection_id = co.id
        LEFT JOIN sender_mappings sm
          ON sm.workspace_id = co.workspace_id AND sm.connection_id = co.id
          AND sm.provider_sender_id = ?
        LEFT JOIN memberships m
          ON m.workspace_id = co.workspace_id AND m.user_id = sm.member_user_id
        LEFT JOIN users u ON u.id = sm.member_user_id
        WHERE co.id = ? AND co.status = 'enabled'
          AND co.authorization_version = ? AND co.provider_account_id = ?
          AND ca.provider_conversation_id = ? AND ca.type = ?
        LIMIT 1
      `).get(
        providerSenderId,
        connectionId,
        authorizationVersion,
        providerAccountId,
        providerConversationId,
        conversationType,
      )
      if (!row || row.allow_reply !== 1) return null

      let capabilities
      try {
        capabilities = JSON.parse(row.capabilities_json)
      } catch {
        return null
      }
      if (!activeCapability(capabilities, 'reply')) return null
      if (conversationType === 'group'
          && (row.channel !== 'wecom' || !mentionsBot || !activeCapability(capabilities, 'group'))) {
        return null
      }

      const queryAllowed = row.allow_query === 1
        && activeCapability(capabilities, 'query')
        && (conversationType !== 'group' || (row.allow_intake === 1 && activeCapability(capabilities, 'intake')))
      const mappedUserId = typeof row.user_id === 'string' ? row.user_id : null
      return {
        workspaceId: row.workspace_id,
        conversationId: row.conversation_id,
        timeZone: row.time_zone,
        userId: queryAllowed ? mappedUserId : null,
        type: row.type,
      }
    },

    requireDisclosableGroup(workspaceId, conversationId) {
      const row = db.prepare(`
        SELECT ca.id, ca.workspace_id, ca.connection_id, ca.type, ca.label, ca.allow_reply,
          ca.version, co.channel, co.status, co.provider_account_id,
          co.authorization_version, co.capabilities_json
        FROM conversation_access ca
        JOIN connections co
          ON co.workspace_id = ca.workspace_id AND co.id = ca.connection_id
        WHERE ca.workspace_id = ? AND ca.id = ?
      `).get(workspaceId, conversationId)
      if (!row) throw notFound()
      let capabilities
      try {
        capabilities = JSON.parse(row.capabilities_json)
      } catch {
        invalidInput('当前连接能力状态无效。')
      }
      if (row.type !== 'group' || row.channel !== 'wecom'
          || !activeBinding(row.status, row.provider_account_id)
          || !activeCapability(capabilities, 'reply')
          || !activeCapability(capabilities, 'group')) {
        invalidInput('目标须为已核验且允许回复的企微群。')
      }
      if (row.allow_reply !== 1) invalidInput('目标须为已核验且允许回复的企微群。')

      return {
        id: row.id,
        workspaceId: row.workspace_id,
        connectionId: row.connection_id,
        channel: row.channel,
        type: row.type,
        label: row.label,
        status: row.status,
        version: row.version,
        authorizationVersion: row.authorization_version,
      }
    },
  }
}

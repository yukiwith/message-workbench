import { ApiError, checkVersion, notFound } from '../access/problem.mjs'
import { activeCapability } from '../access/connections.mjs'
import { inWriteTransaction } from '../storage/sqlite.mjs'
import { readableItemMessage } from './item-scope.mjs'
import { formatTimestamp } from './validation.mjs'

function disclosureView(row, currentContentVersion) {
  return {
    conversationId: row.conversation_id,
    state: row.state === 'approved' && row.content_version !== currentContentVersion ? 'stale' : row.state,
    contentVersion: row.content_version,
    summary: row.summary,
    approvedBy: row.approved_by,
    updatedAt: formatTimestamp(row.updated_at),
    version: row.version,
  }
}

function groupView(row) {
  let capabilities = null
  try {
    capabilities = JSON.parse(row.capabilities_json)
  } catch {
    // An invalid snapshot cannot authorize a new disclosure.
  }

  return {
    id: row.id,
    label: row.label,
    connectionStatus: row.connection_status,
    canApprove: row.connection_status === 'enabled'
      && row.allow_query === 1 && row.allow_reply === 1
      && activeCapability(capabilities, 'query')
      && activeCapability(capabilities, 'reply')
      && activeCapability(capabilities, 'group'),
  }
}

export function createDisclosureService(db, { items, messages, conversations, requireMember, paginate, now = Date.now }) {
  const get = db.prepare('SELECT * FROM item_disclosures WHERE workspace_id = ? AND item_id = ? AND conversation_id = ?')
  const save = db.prepare(`
    INSERT INTO item_disclosures (workspace_id, item_id, conversation_id, content_version, summary, approved_by, updated_at, state)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'approved')
    ON CONFLICT (workspace_id, item_id, conversation_id) DO UPDATE SET state = 'approved',
      content_version = excluded.content_version, summary = excluded.summary, approved_by = excluded.approved_by,
      updated_at = excluded.updated_at, version = item_disclosures.version + 1
  `)
  const revoke = db.prepare(`
    UPDATE item_disclosures SET state = 'revoked', updated_at = ?, version = version + 1
    WHERE workspace_id = ? AND item_id = ? AND conversation_id = ?
  `)

  function requireDisclosableItem(userId, workspaceId, itemId) {
    const item = items.get(userId, workspaceId, itemId)
    requireMember(userId, workspaceId, { permission: 'items:disclose' })
    return item
  }

  return {
    list(userId, workspaceId, itemId, query) {
      const item = requireDisclosableItem(userId, workspaceId, itemId)
      const page = paginate(query, ['item-disclosures', userId, workspaceId, itemId])
      const after = page.after?.[0] ?? null
      const rows = db.prepare(`
        SELECT * FROM item_disclosures WHERE workspace_id = ? AND item_id = ? AND (? IS NULL OR conversation_id > ?)
        ORDER BY conversation_id LIMIT ?
      `).all(workspaceId, itemId, after, after, page.limit + 1)
      return page.page(rows, row => [row.conversation_id], row => disclosureView(row, item.contentVersion))
    },

    listGroupDisclosures(userId, workspaceId, query) {
      requireMember(userId, workspaceId, { permission: 'items:disclose' })
      const page = paginate(query, ['group-disclosures', userId, workspaceId])
      const afterConfirmedAt = page.after?.[0] ?? null
      const afterItemId = page.after?.[1] ?? null
      const rows = db.prepare(`
        SELECT i.id, i.title, i.content_version, i.confirmed_at, owner.username AS owner_name
        FROM items i
        JOIN messages m ON m.workspace_id = i.workspace_id AND m.id = i.message_id
        JOIN users owner ON owner.id = m.owner_user_id
        WHERE i.workspace_id = ?
          AND m.processing_state = 'settled'
          AND NOT EXISTS (
            SELECT 1 FROM item_candidates c
            WHERE c.workspace_id = i.workspace_id AND c.message_id = i.message_id
          )
          AND ${readableItemMessage}
          AND (
            ? IS NULL
            OR i.confirmed_at < ?
            OR (i.confirmed_at = ? AND i.id < ?)
          )
        ORDER BY i.confirmed_at DESC, i.id DESC
        LIMIT ?
      `).all(workspaceId, userId, afterConfirmedAt, afterConfirmedAt, afterConfirmedAt, afterItemId, page.limit + 1)

      const visibleItems = rows.slice(0, page.limit)
      const visibleItemIds = visibleItems.map(row => row.id)
      const disclosuresByItem = new Map(visibleItemIds.map(itemId => [itemId, []]))
      if (visibleItemIds.length > 0) {
        const placeholders = visibleItemIds.map(() => '?').join(', ')
        const disclosureRows = db.prepare(`
          SELECT d.*, i.content_version AS current_content_version
          FROM item_disclosures d
          JOIN items i ON i.workspace_id = d.workspace_id AND i.id = d.item_id
          JOIN conversation_access ca ON ca.workspace_id = d.workspace_id AND ca.id = d.conversation_id
          JOIN connections co ON co.workspace_id = ca.workspace_id AND co.id = ca.connection_id
          WHERE d.workspace_id = ? AND d.item_id IN (${placeholders})
            AND ca.type = 'group' AND co.channel = 'wecom'
            AND (
              (co.provider_account_id IS NOT NULL AND co.status NOT IN ('revoking', 'revoked'))
              OR d.state <> 'revoked'
            )
          ORDER BY d.item_id, d.conversation_id
        `).all(workspaceId, ...visibleItemIds)
        for (const row of disclosureRows) {
          disclosuresByItem.get(row.item_id).push(disclosureView(row, row.current_content_version))
        }
      }

      const groups = db.prepare(`
        SELECT ca.id, ca.label, ca.allow_query, ca.allow_reply,
          co.status AS connection_status, co.capabilities_json
        FROM conversation_access ca
        JOIN connections co ON co.workspace_id = ca.workspace_id AND co.id = ca.connection_id
        WHERE ca.workspace_id = ? AND ca.type = 'group' AND co.channel = 'wecom'
          AND (
            (co.provider_account_id IS NOT NULL AND co.status NOT IN ('revoking', 'revoked'))
            OR EXISTS (
              SELECT 1
              FROM item_disclosures d
              JOIN items i ON i.workspace_id = d.workspace_id AND i.id = d.item_id
              JOIN messages m ON m.workspace_id = i.workspace_id AND m.id = i.message_id
              WHERE d.workspace_id = ca.workspace_id AND d.conversation_id = ca.id
                AND d.state <> 'revoked' AND ${readableItemMessage}
            )
          )
        ORDER BY ca.label COLLATE NOCASE, ca.id
      `).all(workspaceId, userId).map(groupView)

      const itemPage = page.page(rows, row => [row.confirmed_at, row.id], row => ({
        id: row.id,
        title: row.title,
        ownerName: row.owner_name,
        contentVersion: row.content_version,
        disclosures: disclosuresByItem.get(row.id) ?? [],
      }))
      return { groups, ...itemPage }
    },

    put(userId, workspaceId, itemId, conversationId, { state, expectedVersion, summary, contentVersion }) {
      return inWriteTransaction(db, () => {
        const item = requireDisclosableItem(userId, workspaceId, itemId)
        const prior = get.get(workspaceId, itemId, conversationId)
        const at = now()
        if (state === 'approved') {
          conversations.requireDisclosableGroup(workspaceId, conversationId)
          checkVersion(expectedVersion, prior?.version ?? null)
          checkVersion(contentVersion, item.contentVersion)
          const safeSummary = typeof summary === 'string' ? summary.trim() : ''
          if (!safeSummary || [...safeSummary].length > 200 || !safeSummary.isWellFormed()
              || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(safeSummary)) {
            throw new ApiError(422, 'INVALID_INPUT', '群摘要须包含有效文字。')
          }
          if (prior?.state === 'approved' && prior.content_version === contentVersion && prior.summary === safeSummary) {
            return { created: false, view: disclosureView(prior, item.contentVersion) }
          }
          save.run(workspaceId, itemId, conversationId, contentVersion, safeSummary, userId, at)
        } else if (state === 'revoked') {
          if (!prior) throw notFound()
          checkVersion(expectedVersion, prior.version)
          if (prior.state === 'revoked') return { created: false, view: disclosureView(prior, item.contentVersion) }
          revoke.run(at, workspaceId, itemId, conversationId)
        } else {
          throw new ApiError(422, 'INVALID_INPUT', '群披露状态无效。')
        }

        const view = disclosureView(get.get(workspaceId, itemId, conversationId), item.contentVersion)
        messages.recordHistory({
          workspaceId, messageId: item.messageId, userId, action: state === 'approved' ? 'disclosure.approved' : 'disclosure.revoked',
          version: view.version, at,
        })
        return { created: !prior, view }
      })
    },
  }
}

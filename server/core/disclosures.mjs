import { ApiError, checkVersion, notFound } from '../access/problem.mjs'
import { inWriteTransaction } from '../storage/sqlite.mjs'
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

import { randomUUID } from 'node:crypto'
import { formatTimestamp } from './validation.mjs'

export function createHistoryWriter(db, { now = Date.now } = {}) {
  const insert = db.prepare(`
    INSERT INTO message_history (
      id, workspace_id, message_id, actor_user_id, private_user_id,
      action, changed_fields_json, version, "at"
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  return function recordHistory({
    workspaceId,
    messageId,
    userId = null,
    action,
    changedFields = [],
    version,
    privateUserId = null,
    at = now(),
  } = {}) {
    const id = randomUUID()
    insert.run(
      id,
      workspaceId,
      messageId,
      userId,
      privateUserId,
      action,
      JSON.stringify(changedFields),
      version,
      at,
    )
    return id
  }
}

export function createHistoryReader(db, paginate) {
  const select = db.prepare(`
    SELECT h.id, h.actor_user_id, u.username AS actor_username, h.action,
      h.changed_fields_json, h.version, h."at"
    FROM message_history h LEFT JOIN users u ON u.id = h.actor_user_id
    WHERE h.workspace_id = ? AND h.message_id = ?
      AND (h.private_user_id IS NULL OR h.private_user_id = ?)
      AND (h."at", h.id) < (?, ?)
    ORDER BY h."at" DESC, h.id DESC LIMIT ?
  `)
  const selectFirst = db.prepare(`
    SELECT h.id, h.actor_user_id, u.username AS actor_username, h.action,
      h.changed_fields_json, h.version, h."at"
    FROM message_history h LEFT JOIN users u ON u.id = h.actor_user_id
    WHERE h.workspace_id = ? AND h.message_id = ?
      AND (h.private_user_id IS NULL OR h.private_user_id = ?)
    ORDER BY h."at" DESC, h.id DESC LIMIT ?
  `)

  return function listHistory({ workspaceId, messageId, userId, query = {} } = {}) {
    const paging = paginate(query, ['message-history', userId, workspaceId, messageId])
    const rows = paging.after
      ? select.all(workspaceId, messageId, userId, paging.after[0], paging.after[1], paging.limit + 1)
      : selectFirst.all(workspaceId, messageId, userId, paging.limit + 1)

    return paging.page(rows, row => [row.at, row.id], row => ({
      id: row.id,
      at: formatTimestamp(row.at),
      actor: row.actor_user_id === null ? { type: 'system', id: 'workbench', displayName: '工作台' } : {
        type: 'user',
        id: row.actor_user_id,
        displayName: row.actor_username ?? '本机用户',
      },
      action: row.action,
      changedFields: JSON.parse(row.changed_fields_json),
      version: row.version,
    }))
  }
}

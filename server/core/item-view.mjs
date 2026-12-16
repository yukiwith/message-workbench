import { formatTimestamp } from './validation.mjs'

export function itemViewFromRow(row) {
  if (!row) return null

  const view = {
    id: row.id, messageId: row.message_id, kind: row.kind, title: row.title,
    ...JSON.parse(row.fields_json),
    version: row.version, contentVersion: row.content_version,
    evidence: JSON.parse(row.evidence_json),
    confirmedAt: formatTimestamp(row.confirmed_at), updatedAt: formatTimestamp(row.updated_at),
  }
  if (row.kind === 'todo') {
    return { ...view, dueAt: formatTimestamp(row.due_at), completionState: row.completion_state }
  }
  if (row.kind === 'notification') return { ...view, readAt: formatTimestamp(row.read_at) }
  return { ...view, startAt: formatTimestamp(row.start_at), endAt: formatTimestamp(row.end_at) }
}

export function getItemView(db, workspaceId, messageId, userId) {
  const row = db.prepare(`
    SELECT i.*, s.read_at
    FROM items i LEFT JOIN item_user_states s
      ON s.workspace_id = i.workspace_id AND s.item_id = i.id AND s.user_id = ?
    WHERE i.workspace_id = ? AND i.message_id = ?
  `).get(userId, workspaceId, messageId)
  return itemViewFromRow(row)
}

export function getCandidateView(db, workspaceId, messageId) {
  const row = db.prepare(`
    SELECT id, item_json, evidence_json, reasons_json FROM item_candidates WHERE workspace_id = ? AND message_id = ?
  `).get(workspaceId, messageId)
  if (!row) return null
  return {
    id: row.id,
    item: row.item_json === null ? null : JSON.parse(row.item_json),
    evidence: JSON.parse(row.evidence_json),
    reasons: JSON.parse(row.reasons_json),
  }
}

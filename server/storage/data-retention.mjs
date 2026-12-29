import { readableItemMessage } from '../core/item-scope.mjs'
import { formatTimestamp } from '../core/validation.mjs'
import { createClearedSources } from './cleared-sources.mjs'
import { inWriteTransaction } from './sqlite.mjs'

const dayMs = 24 * 60 * 60 * 1000
const activeGraceDays = 30
const warningDays = 14

export const retentionPolicy = Object.freeze({
  businessDays: 90, activeMaxDays: 365, auditDays: 180, backupDays: 14, replayGuardDays: 30,
})

// A content edit must not extend a completed todo's retention. Completion history
// is authoritative, with the item's update time as a fallback for older rows.
const retentionRows = `
  SELECT r.id, i.id AS item_id, i.kind, i.title,
    i.completion_state, COALESCE(i.end_at, i.start_at) AS schedule_end,
    MIN(r.received_at + ${retentionPolicy.activeMaxDays * dayMs},
      MAX(r.received_at + ${retentionPolicy.businessDays * dayMs}, CASE
        WHEN i.kind = 'todo' AND i.completion_state = 'open' THEN r.received_at + ${retentionPolicy.activeMaxDays * dayMs}
        WHEN i.kind = 'todo' THEN COALESCE((
          SELECT MAX(h."at") FROM message_history h
          WHERE h.workspace_id = m.workspace_id AND h.message_id = m.id AND h.action = 'completion_changed'
            AND json_extract(h.changed_fields_json, '$[0].after') = 'done'
        ), i.updated_at) + ${activeGraceDays * dayMs}
        WHEN i.kind = 'schedule' THEN COALESCE(i.end_at, i.start_at) + ${activeGraceDays * dayMs}
        ELSE r.received_at
      END)
    ) AS expires_at
  FROM raw_messages r
  LEFT JOIN messages m ON m.workspace_id = r.workspace_id AND m.raw_id = r.id
  LEFT JOIN items i ON i.workspace_id = m.workspace_id AND i.message_id = m.id
  WHERE r.workspace_id = ?
`

const rawTargets = 'SELECT id FROM temp.data_removal_raw'
const messageTargets = `SELECT id FROM messages WHERE raw_id IN (${rawTargets})`
const eventTargets = 'SELECT id FROM temp.data_removal_events'

export function createDataRetention(db, { recordAudit, now = Date.now }) {
  const clearedSources = createClearedSources(db)
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS data_removal_raw (id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE IF NOT EXISTS data_removal_events (id TEXT PRIMARY KEY) WITHOUT ROWID;
  `)
  const selectAll = db.prepare(`
    INSERT INTO temp.data_removal_raw SELECT id FROM raw_messages WHERE workspace_id = ?
  `)
  const selectExpired = db.prepare(`
    INSERT INTO temp.data_removal_raw SELECT id FROM (${retentionRows}) WHERE expires_at <= ?
  `)
  const selectMessage = db.prepare(`
    INSERT INTO temp.data_removal_raw SELECT raw_id FROM messages WHERE workspace_id = ? AND id = ?
  `)
  const hasRemovalTarget = db.prepare('SELECT 1 FROM temp.data_removal_raw LIMIT 1')
  const selectEvents = db.prepare(`
    INSERT INTO temp.data_removal_events SELECT e.id FROM bridge_events e
    WHERE e.workspace_id = ? AND (
      ? = 1 OR e.message_id IN (${messageTargets}) OR (e.received_at <= ? AND (
        e.disposition = 'query_registered' OR NOT EXISTS (
          SELECT 1 FROM messages WHERE workspace_id = e.workspace_id AND id = e.message_id
        )
      ))
    )
  `)
  const selectMessageEvents = db.prepare(`
    INSERT INTO temp.data_removal_events
    SELECT id FROM bridge_events WHERE workspace_id = ? AND message_id = ?
  `)
  const sources = db.prepare(`
    SELECT r.id, r.workspace_id, r.channel_id, r.connection_id, r.conversation_id, r.external_message_id,
      r.received_at, m.id AS message_id
    FROM raw_messages r LEFT JOIN messages m ON m.workspace_id = r.workspace_id AND m.raw_id = r.id
    WHERE r.id IN (${rawTargets})
  `)
  const bridgeSources = db.prepare(`
    SELECT id, workspace_id, connection_id, source_key FROM bridge_events WHERE id IN (${eventTargets})
  `)
  const legacySources = db.prepare(`
    SELECT legacy_workspace_id, legacy_channel_id, legacy_connection_id,
           legacy_conversation_id, legacy_external_message_id
    FROM m0_import_sources WHERE workspace_id = ? AND message_id IN (${messageTargets})
  `)
  const countDerived = db.prepare(`
    SELECT
      (SELECT count(*) FROM messages WHERE raw_id IN (${rawTargets})) AS messages,
      (SELECT count(*) FROM items WHERE workspace_id = :workspaceId AND message_id IN (${messageTargets})) AS items,
      (SELECT count(*) FROM item_candidates WHERE workspace_id = :workspaceId AND message_id IN (${messageTargets})) AS candidates,
      (SELECT count(*) FROM item_disclosures d JOIN items i ON i.workspace_id = d.workspace_id AND i.id = d.item_id
        WHERE d.workspace_id = :workspaceId AND i.message_id IN (${messageTargets})) AS disclosures,
      (SELECT count(*) FROM bridge_deliveries WHERE event_id IN (${eventTargets})) AS deliveries,
      (SELECT count(*) FROM bridge_deliveries WHERE event_id IN (${eventTargets}) AND state = 'pending') AS pendingDeliveries,
      (SELECT count(*) FROM bridge_deliveries WHERE event_id IN (${eventTargets}) AND state = 'in_flight') AS inFlightDeliveries
  `)
  const deleteExports = db.prepare(`
    DELETE FROM data_exports WHERE operation_id IN (SELECT id FROM data_operations WHERE workspace_id = ?)
  `)
  const blockQueuedExports = db.prepare(`
    UPDATE data_operations SET state = 'blocked', failure_code = 'SOURCE_CLEARED', updated_at = ?
    WHERE workspace_id = ? AND type = 'data_export' AND state = 'queued'
  `)
  const deleteJobs = db.prepare(`DELETE FROM extraction_jobs WHERE workspace_id = ? AND raw_id IN (${rawTargets})`)
  const deleteReviewRequests = db.prepare(`
    DELETE FROM request_idempotency WHERE workspace_scope = ? AND (
      (? = 1 AND operation GLOB 'message.review:*') OR operation IN (
        SELECT 'message.review:' || id FROM messages WHERE raw_id IN (${rawTargets})
      )
    )
  `)
  const deleteExtractions = db.prepare(`DELETE FROM extractions WHERE raw_id IN (${rawTargets})`)
  const deleteRaw = db.prepare(`DELETE FROM raw_messages WHERE id IN (${rawTargets})`)
  const deleteEvents = db.prepare(`DELETE FROM bridge_events WHERE id IN (${eventTargets})`)
  const deleteMessageIncidents = db.prepare(`
    DELETE FROM channel_incidents WHERE workspace_id = ? AND first_message_id = ?
  `)
  const deleteMessageExports = db.prepare(`
    DELETE FROM data_exports
    WHERE operation_id IN (
      SELECT f.operation_id
      FROM data_exports f
      JOIN data_operations o ON o.id = f.operation_id
      JOIN json_each(f.payload, '$.records') AS record
      WHERE o.workspace_id = ? AND json_extract(record.value, '$.id') = ?
    )
  `)
  const deleteIncidents = db.prepare(`
    DELETE FROM channel_incidents WHERE workspace_id = ? AND (
      ? = 1 OR first_message_id IN (${messageTargets}) OR created_at <= ?
    )
  `)
  const expireAudit = db.prepare('DELETE FROM audit_events WHERE created_at <= ?')
  const expiringWorkspaces = db.prepare(`
    SELECT workspace_id FROM raw_messages WHERE received_at <= ?
    UNION SELECT workspace_id FROM bridge_events WHERE received_at <= ?
    UNION SELECT workspace_id FROM channel_incidents WHERE created_at <= ?
  `)
  const expiringItems = db.prepare(`
    SELECT item_id, kind, title, expires_at, COUNT(*) OVER () AS total_count
    FROM (${retentionRows} AND ${readableItemMessage})
    WHERE expires_at > ? AND expires_at <= ? AND (completion_state = 'open' OR schedule_end > ?)
    ORDER BY expires_at, item_id LIMIT 10
  `)

  function clear(workspaceId, { operationId = null, userId = null, timestamp }) {
    if (!db.isTransaction) throw new Error('数据清理与审计须在同一事务执行。')
    const wholeWorkspace = operationId !== null
    const cutoff = timestamp - retentionPolicy.businessDays * dayMs
    if (wholeWorkspace) selectAll.run(workspaceId)
    else selectExpired.run(workspaceId, timestamp)
    selectEvents.run(workspaceId, Number(wholeWorkspace), cutoff)

    const messageIds = []
    const bridgeEventIds = []
    const unlinkedRaw = []
    const expiresAt = timestamp + retentionPolicy.replayGuardDays * dayMs
    for (const source of sources.iterate()) {
      const key = [source.workspace_id, source.channel_id, source.connection_id, source.conversation_id, source.external_message_id]
      clearedSources.remember('message', key, expiresAt)
      if (!wholeWorkspace) {
        if (source.message_id) messageIds.push(source.message_id)
        else unlinkedRaw.push({ id: source.id, receivedAt: source.received_at })
      }
    }
    for (const source of bridgeSources.iterate()) {
      clearedSources.remember('bridge', [source.workspace_id, source.connection_id, source.source_key], expiresAt)
      if (!wholeWorkspace) bridgeEventIds.push(source.id)
    }
    for (const source of legacySources.iterate(workspaceId)) {
      const key = [source.legacy_workspace_id, source.legacy_channel_id, source.legacy_connection_id,
        source.legacy_conversation_id, source.legacy_external_message_id]
      clearedSources.remember('m0', key, expiresAt)
    }

    const counts = countDerived.get({ workspaceId })
    counts.incidents = deleteIncidents.run(workspaceId, Number(wholeWorkspace), cutoff).changes
    counts.reviewRequests = deleteReviewRequests.run(workspaceId, Number(wholeWorkspace)).changes
    counts.extractionJobs = deleteJobs.run(workspaceId).changes
    counts.extractions = deleteExtractions.run().changes
    counts.bridgeEvents = deleteEvents.run().changes
    counts.rawMessages = deleteRaw.run().changes
    counts.exportFiles = wholeWorkspace || counts.rawMessages > 0 ? deleteExports.run(workspaceId).changes : 0
    if (wholeWorkspace) blockQueuedExports.run(timestamp, workspaceId)
    db.exec('DELETE FROM temp.data_removal_events; DELETE FROM temp.data_removal_raw;')

    if (!wholeWorkspace && !Object.values(counts).some(count => count > 0)) return null
    const auditId = recordAudit({
      workspaceId, actorUserId: userId,
      action: wholeWorkspace ? 'data.purge' : 'data.retention',
      subjectId: operationId ?? workspaceId,
      details: wholeWorkspace ? { scope: 'workspace', clearedAt: timestamp, counts }
        : { scope: 'expired', clearedAt: timestamp, messageIds, bridgeEventIds, unlinkedRaw, incidentCutoff: cutoff, counts },
    })
    return { counts, auditId }
  }

  return {
    clear,

    clearMessage(workspaceId, messageId, { timestamp }) {
      if (!db.isTransaction) throw new Error('单条消息删除与来源防重放清理须在同一事务执行。')
      db.exec('DELETE FROM temp.data_removal_events; DELETE FROM temp.data_removal_raw;')
      selectMessage.run(workspaceId, messageId)
      if (hasRemovalTarget.get() === undefined) {
        return null
      }
      selectMessageEvents.run(workspaceId, messageId)

      const expiresAt = timestamp + retentionPolicy.replayGuardDays * dayMs
      for (const source of sources.iterate()) {
        clearedSources.remember('message', [source.workspace_id, source.channel_id, source.connection_id,
          source.conversation_id, source.external_message_id], expiresAt)
      }
      for (const source of bridgeSources.iterate()) {
        clearedSources.remember('bridge', [source.workspace_id, source.connection_id, source.source_key], expiresAt)
      }
      for (const source of legacySources.iterate(workspaceId)) {
        clearedSources.remember('m0', [source.legacy_workspace_id, source.legacy_channel_id,
          source.legacy_connection_id, source.legacy_conversation_id, source.legacy_external_message_id], expiresAt)
      }

      const counts = countDerived.get({ workspaceId })
      counts.incidents = deleteMessageIncidents.run(workspaceId, messageId).changes
      counts.reviewRequests = deleteReviewRequests.run(workspaceId, 0).changes
      counts.extractionJobs = deleteJobs.run(workspaceId).changes
      counts.extractions = deleteExtractions.run().changes
      counts.bridgeEvents = deleteEvents.run().changes
      counts.rawMessages = deleteRaw.run().changes
      counts.exportFiles = deleteMessageExports.run(workspaceId, messageId).changes
      db.exec('DELETE FROM temp.data_removal_events; DELETE FROM temp.data_removal_raw;')
      return counts
    },

    sweep() {
      const timestamp = now()
      const cutoff = timestamp - retentionPolicy.businessDays * dayMs
      const workspaces = expiringWorkspaces.all(cutoff, cutoff, cutoff)
      for (const { workspace_id: workspaceId } of workspaces) {
        inWriteTransaction(db, () => clear(workspaceId, { timestamp }))
      }
      expireAudit.run(timestamp - retentionPolicy.auditDays * dayMs)
      clearedSources.removeExpired(timestamp)
    },

    status(userId, workspaceId) {
      const timestamp = now()
      const rows = expiringItems.all(workspaceId, userId, timestamp, timestamp + warningDays * dayMs, timestamp)
      return {
        policy: { ...retentionPolicy, activeGraceDays }, warningDays, expiringCount: rows[0]?.total_count ?? 0,
        expiringItems: rows.map(row => ({
          itemId: row.item_id, kind: row.kind, title: row.title, expiresAt: formatTimestamp(row.expires_at),
        })),
      }
    },
  }
}

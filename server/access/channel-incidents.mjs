import { randomUUID } from 'node:crypto'
import { formatTimestamp } from '../core/validation.mjs'
import { inWriteTransaction } from '../storage/sqlite.mjs'
import { ApiError, checkVersion, notFound } from './problem.mjs'

const incidentRows = `
  SELECT i.*, m.id AS readable_message_id
  FROM channel_incidents i
  LEFT JOIN messages m ON m.workspace_id = i.workspace_id AND m.id = i.first_message_id
    AND (m.visibility = 'workspace' OR m.owner_user_id = ?)
  WHERE i.workspace_id = ?
`

function view(row) {
  return {
    id: row.id,
    connectionId: row.connection_id,
    reason: row.reason,
    sourceTag: row.source_tag,
    firstMessageId: row.readable_message_id,
    status: row.status,
    resolution: row.resolution,
    createdAt: formatTimestamp(row.created_at),
    version: row.version,
  }
}

export function createChannelIncidentService(db, { requireMember, recordAudit, paginate, now }) {
  const find = db.prepare(`${incidentRows} AND i.id = ?`)
  const create = db.prepare(`
    INSERT INTO channel_incidents (id, workspace_id, connection_id, reason, source_tag, first_message_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, connection_id, reason, source_tag) WHERE status = 'open' DO NOTHING
  `)
  const markResolved = db.prepare(`
    UPDATE channel_incidents SET status = 'resolved', resolution = ?, version = version + 1
    WHERE workspace_id = ? AND id = ?
  `)

  return {
    record({ workspaceId, connectionId, reason, sourceTag, firstMessageId = null }) {
      create.run(randomUUID(), workspaceId, connectionId, reason, sourceTag, firstMessageId, now())
    },

    list(userId, workspaceId, { connectionId = null, status = null, ...query }) {
      requireMember(userId, workspaceId, { permission: 'connections:manage' })
      const page = paginate(query, ['channel-incidents', userId, workspaceId, connectionId, status])
      const conditions = []
      const values = [userId, workspaceId]
      if (connectionId) {
        conditions.push('AND i.connection_id = ?')
        values.push(connectionId)
      }
      if (status) {
        conditions.push('AND i.status = ?')
        values.push(status)
      }
      if (page.after) {
        conditions.push('AND (i.created_at, i.id) < (?, ?)')
        values.push(...page.after)
      }
      const rows = db.prepare(`${incidentRows} ${conditions.join(' ')} ORDER BY i.created_at DESC, i.id DESC LIMIT ?`)
        .all(...values, page.limit + 1)
      return page.page(rows, row => [row.created_at, row.id], view)
    },

    resolve(userId, workspaceId, incidentId, { expectedVersion, resolution }) {
      if (!resolution.trim() || !resolution.isWellFormed() || resolution.includes('\0')) {
        throw new ApiError(422, 'INVALID_INPUT', 'resolution 须为有效文字。')
      }
      return inWriteTransaction(db, () => {
        requireMember(userId, workspaceId, { permission: 'connections:manage' })
        const row = find.get(userId, workspaceId, incidentId)
        if (!row) throw notFound()
        checkVersion(expectedVersion, row.version)
        if (row.status === 'resolved') return view(row)
        markResolved.run(resolution.trim(), workspaceId, incidentId)
        recordAudit({ workspaceId, actorUserId: userId, action: 'connection.incident_resolved', subjectId: incidentId })
        return view(find.get(userId, workspaceId, incidentId))
      })
    },
  }
}

import { randomUUID } from 'node:crypto'

export function createExtractionQueue(db) {
  const enqueue = db.prepare('INSERT INTO extraction_jobs (id, workspace_id, raw_id, available_at) VALUES (?, ?, ?, ?)')
  const claim = db.prepare(`
    UPDATE extraction_jobs SET state = 'running', generation = generation + 1, lease_token = ?, lease_expires_at = ?
    WHERE id = (
      SELECT id FROM extraction_jobs
      WHERE (state = 'queued' AND available_at <= ?) OR (state = 'running' AND lease_expires_at <= ?)
      ORDER BY CASE state WHEN 'queued' THEN available_at ELSE lease_expires_at END, id LIMIT 1
    )
    RETURNING id, workspace_id AS workspaceId, raw_id AS rawId, generation,
      lease_token AS leaseToken, lease_expires_at AS leaseExpiresAt
  `)
  const finish = db.prepare(`
    UPDATE extraction_jobs SET state = ?, lease_token = NULL, lease_expires_at = NULL
    WHERE id = ? AND workspace_id = ? AND raw_id = ? AND state = 'running'
      AND generation = ? AND lease_token = ? AND lease_expires_at > ?
  `)

  return {
    enqueue(workspaceId, rawId, availableAt = Date.now()) {
      const id = randomUUID()
      enqueue.run(id, workspaceId, rawId, availableAt)
      return id
    },

    claim({ leaseMs, now = Date.now() }) {
      const expiresAt = now + leaseMs
      if (!Number.isSafeInteger(now) || !Number.isSafeInteger(leaseMs) || leaseMs <= 0 || !Number.isSafeInteger(expiresAt)) {
        throw new RangeError('整理任务租约时长或起止时间无效')
      }
      return claim.all(randomUUID(), expiresAt, now, now)[0] ?? null
    },

    finish({ id, workspaceId, rawId, generation, leaseToken }, state, now = Date.now()) {
      return finish.run(state, id, workspaceId, rawId, generation, leaseToken, now).changes === 1
    },
  }
}

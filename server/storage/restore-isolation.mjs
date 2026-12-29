import { assertIntegrity, MaintenanceError } from './migrate.mjs'
import { inWriteTransaction, isStorageEnvironmentError } from './sqlite.mjs'

export function readRestoreIsolation(db) {
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'restore_isolation' AND type = 'table'").get()
  if (!table) return null
  const row = db.prepare(`
    SELECT snapshot_id AS snapshotId, audit_through AS auditThrough, restored_at AS restoredAt
    FROM restore_isolation WHERE singleton = 1
  `).get()
  return row ? { ...row, restoredAt: new Date(row.restoredAt).toISOString() } : null
}

export function assertOperationalDatabase(db) {
  let isolation
  try {
    isolation = readRestoreIsolation(db)
  } catch (error) {
    if (isStorageEnvironmentError(error)) throw error
    throw new MaintenanceError('无法读取数据库的恢复隔离记录。', { cause: error })
  }
  if (isolation) {
    throw new MaintenanceError('此数据库处于恢复隔离状态。请核对快照后的清除、撤销和业务变更。')
  }
}

export function isolateRestoredDatabase(db, { snapshotId, auditThrough }, now = Date.now()) {
  return inWriteTransaction(db, () => {
    db.prepare('INSERT INTO restore_isolation VALUES (1, ?, ?, ?)').run(snapshotId, auditThrough, now)
    const { changes: cancelledDeliveries } = db.prepare(`
      UPDATE bridge_deliveries SET state = 'cancelled' WHERE state = 'pending'
    `).run()
    const { changes: unknownDeliveries } = db.prepare(`
      UPDATE bridge_deliveries SET state = 'unknown' WHERE state = 'in_flight'
    `).run()
    db.exec("UPDATE bridge_delivery_attempts SET state = 'unknown' WHERE state = 'in_flight'")
    const { changes: suspendedConnections } = db.prepare(`
      UPDATE connections SET
        status = CASE WHEN status = 'enabled' THEN 'disabled' ELSE status END,
        authorization_version = authorization_version + 1, version = version + 1,
        gateway_state = NULL, gateway_observed_at = NULL, gateway_reported_authorization_version = NULL,
        updated_at = MAX(updated_at, ?)
      WHERE status <> 'revoked'
    `).run(now)
    const { changes: revokedSessions } = db.prepare('DELETE FROM sessions').run()
    db.exec('DELETE FROM data_exports')
    db.prepare(`
      UPDATE data_operations SET state = 'blocked', failure_code = 'AUTHORIZATION_CHANGED',
        updated_at = MAX(updated_at, ?)
      WHERE state = 'queued'
    `).run(now)
    assertIntegrity(db)
    return { revokedSessions, suspendedConnections, cancelledDeliveries, unknownDeliveries }
  })
}

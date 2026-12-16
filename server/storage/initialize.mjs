import { randomBytes, randomUUID } from 'node:crypto'
import { workspacePermissions } from '../access/permissions.mjs'
import { MaintenanceError } from './migrate.mjs'
import { inWriteTransaction } from './sqlite.mjs'

export function instanceNeedsSetup(db) {
  if (db.prepare('SELECT 1 FROM workbench_instance WHERE singleton = 1').get()) return false
  const occupied = db.prepare('SELECT EXISTS(SELECT 1 FROM users) OR EXISTS(SELECT 1 FROM workspaces) AS occupied').get()
  if (occupied.occupied) throw new MaintenanceError('管理员初始化记录不完整。请保留数据库并检查现有数据。')
  return true
}

export function initializeInstance(db, { username, passwordHash, workspaceName }) {
  return inWriteTransaction(db, () => {
    if (!instanceNeedsSetup(db)) throw new MaintenanceError('工作台已经初始化。')
    const userId = randomUUID()
    const workspaceId = randomUUID()
    const now = Date.now()
    db.prepare('INSERT INTO users (id, username, password_hash, created_at, can_create_workspaces) VALUES (?, ?, ?, ?, 1)')
      .run(userId, username, passwordHash, now)
    db.prepare('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)')
      .run(workspaceId, workspaceName, now)
    db.prepare("INSERT INTO memberships (workspace_id, user_id, role, permissions_json) VALUES (?, ?, 'admin', ?)")
      .run(workspaceId, userId, JSON.stringify(workspacePermissions))
    db.prepare('INSERT INTO workbench_instance (singleton, id, created_at, cursor_key) VALUES (1, ?, ?, ?)')
      .run(randomUUID(), now, randomBytes(32).toString('hex'))
    return { userId, workspaceId }
  })
}

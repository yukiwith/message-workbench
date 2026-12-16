import { randomUUID } from 'node:crypto'
import { inWriteTransaction } from '../storage/sqlite.mjs'
import { workspacePermissions } from './permissions.mjs'
import { ApiError, checkVersion, forbidden, notFound } from './problem.mjs'

const retention = Object.freeze({ businessDays: 90, activeMaxDays: 365, auditDays: 180, backupDays: 14, replayGuardDays: 30 })

function assignedPermissions(row) {
  const values = JSON.parse(row.permissions_json)
  return Array.isArray(values) ? workspacePermissions.filter(value => values.includes(value)) : []
}

function workspaceView(row) {
  return {
    id: row.id, name: row.name, timeZone: row.time_zone, role: row.role,
    permissions: assignedPermissions(row), version: row.version, retention,
  }
}

function memberView(row) {
  return {
    userId: row.user_id, username: row.username, role: row.role, status: row.status,
    permissions: assignedPermissions(row), version: row.version,
  }
}

function workspaceName(input) {
  const name = input.trim()
  if (!name || name.includes('\0')) throw new ApiError(422, 'INVALID_INPUT', '工作区名称须包含有效文字。')
  return name
}

function ianaTimeZone(input) {
  if (/^[a-z][a-z0-9_+./-]*$/iu.test(input)) {
    try {
      return new Intl.DateTimeFormat('en', { timeZone: input }).resolvedOptions().timeZone
    } catch (error) {
      if (!(error instanceof RangeError)) throw error
    }
  }
  throw new ApiError(422, 'INVALID_INPUT', '工作区时区须为有效的 IANA 时区。')
}

export function createWorkspaceService(db, { paginate, idempotentCreate, recordAudit, now = Date.now }) {
  const membershipSelect = `
    SELECT w.id, w.name, w.time_zone, w.version, m.role, m.permissions_json
    FROM memberships m JOIN workspaces w ON w.id = m.workspace_id JOIN users u ON u.id = m.user_id
    WHERE m.user_id = ? AND m.status = 'active' AND u.status = 'active'
  `
  const getMembership = db.prepare(`${membershipSelect} AND w.id = ?`)
  const listMemberships = db.prepare(`
    ${membershipSelect} AND (? IS NULL OR (w.name, w.id) > (?, ?))
    ORDER BY w.name, w.id LIMIT ?
  `)
  const mayCreate = db.prepare("SELECT 1 FROM users WHERE id = ? AND status = 'active' AND can_create_workspaces = 1")
  const addWorkspace = db.prepare('INSERT INTO workspaces (id, name, time_zone, created_at) VALUES (?, ?, ?, ?)')
  const updateWorkspace = db.prepare('UPDATE workspaces SET name = ?, time_zone = ?, version = version + 1 WHERE id = ?')

  const memberSelect = `
    SELECT m.user_id, u.username, u.status AS user_status, m.role, m.status, m.permissions_json, m.version
    FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ?
  `
  const getMember = db.prepare(`${memberSelect} AND u.id = ?`)
  const memberList = db.prepare(`
    ${memberSelect} AND (? IS NULL OR (u.username, u.id) > (?, ?))
    ORDER BY u.username, u.id LIMIT ?
  `)
  const memberAccount = db.prepare('SELECT status FROM users WHERE id = ?')
  const adminCount = db.prepare(`
    SELECT count(*) AS count FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.workspace_id = ? AND m.role = 'admin' AND m.status = 'active' AND u.status = 'active'
  `)
  const addMember = db.prepare(`
    INSERT INTO memberships (workspace_id, user_id, role, status, permissions_json) VALUES (?, ?, ?, ?, ?)
  `)
  const updateMember = db.prepare(`
    UPDATE memberships SET role = ?, status = ?, permissions_json = ?, version = version + 1
    WHERE workspace_id = ? AND user_id = ?
  `)

  function requireMember(userId, workspaceId, { admin = false, permission } = {}) {
    const row = getMembership.get(userId, workspaceId)
    if (!row) throw notFound()
    if ((admin && row.role !== 'admin') || (permission && !assignedPermissions(row).includes(permission))) {
      throw forbidden()
    }
    return row
  }

  return {
    requireMember,

    list(userId, query) {
      const { limit, after, page } = paginate(query, ['workspaces', userId])
      const [name, id] = after ?? [null, null]
      const rows = listMemberships.all(userId, name, name, id, limit + 1)
      return page(rows, row => [row.name, row.id], workspaceView)
    },

    get(userId, workspaceId) {
      return workspaceView(requireMember(userId, workspaceId))
    },

    create(userId, key, { name: inputName, timeZone: inputZone = 'Asia/Shanghai' }) {
      return inWriteTransaction(db, () => {
        if (!mayCreate.get(userId)) throw forbidden()
        const name = workspaceName(inputName)
        const timeZone = ianaTimeZone(inputZone)
        return idempotentCreate({
          userId, workspaceScope: '', operation: 'workspace.create', key, body: { name, timeZone },
          create() {
            const id = randomUUID()
            addWorkspace.run(id, name, timeZone, now())
            addMember.run(id, userId, 'admin', 'active', JSON.stringify(workspacePermissions))
            recordAudit({ workspaceId: id, actorUserId: userId, action: 'workspace.create', subjectId: id })
            return id
          },
          read: id => workspaceView(requireMember(userId, id)),
        })
      })
    },

    change(userId, workspaceId, { expectedVersion, name, timeZone }) {
      return inWriteTransaction(db, () => {
        const prior = requireMember(userId, workspaceId, { admin: true })
        checkVersion(expectedVersion, prior.version)
        const nextName = name === undefined ? prior.name : workspaceName(name)
        const nextZone = timeZone === undefined ? prior.time_zone : ianaTimeZone(timeZone)
        updateWorkspace.run(nextName, nextZone, workspaceId)
        recordAudit({ workspaceId, actorUserId: userId, action: 'workspace.update', subjectId: workspaceId })
        return workspaceView(requireMember(userId, workspaceId))
      })
    },

    listMembers(userId, workspaceId, query) {
      requireMember(userId, workspaceId, { admin: true })
      const { limit, after, page } = paginate(query, ['members', userId, workspaceId])
      const [username, id] = after ?? [null, null]
      const rows = memberList.all(workspaceId, username, username, id, limit + 1)
      return page(rows, row => [row.username, row.user_id], memberView)
    },

    putMember(userId, workspaceId, targetUserId, { expectedVersion, role, status, permissions }) {
      return inWriteTransaction(db, () => {
        const actor = requireMember(userId, workspaceId, { admin: true })
        const prior = getMember.get(workspaceId, targetUserId)
        const account = memberAccount.get(targetUserId)
        if (!account || ((!prior || status === 'active') && account.status !== 'active')) throw notFound()
        checkVersion(expectedVersion, prior?.version ?? null)

        const removingAdmin = prior?.role === 'admin' && prior.status === 'active' && prior.user_status === 'active'
          && (role !== 'admin' || status !== 'active')
        if (removingAdmin && adminCount.get(workspaceId).count === 1) {
          throw new ApiError(409, 'LAST_ADMIN_REQUIRED', '工作区至少须有一名有效管理员。')
        }
        const mayDelegate = assignedPermissions(actor)
        if (targetUserId === userId || permissions.some(permission => !mayDelegate.includes(permission))) {
          throw forbidden()
        }

        const granted = JSON.stringify(workspacePermissions.filter(permission => permissions.includes(permission)))
        if (prior) updateMember.run(role, status, granted, workspaceId, targetUserId)
        else addMember.run(workspaceId, targetUserId, role, status, granted)
        const view = memberView(getMember.get(workspaceId, targetUserId))
        recordAudit({
          workspaceId, actorUserId: userId, action: 'membership.set', subjectId: targetUserId,
          details: { role, status, permissions: view.permissions, version: view.version },
        })
        return { view, created: !prior }
      })
    },
  }
}

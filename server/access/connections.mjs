import { randomUUID } from 'node:crypto'
import { ApiError, checkVersion, forbidden, notFound } from './problem.mjs'
import { inWriteTransaction } from '../storage/sqlite.mjs'

const channels = new Set(['wecom', 'wechat'])
const capabilityNames = ['intake', 'query', 'reply', 'group', 'media', 'proactive']
const capabilityStates = new Set(['unverified', 'available', 'conditional', 'unavailable'])

const selectConnection = `
  SELECT id, workspace_id, channel, label, status, provider_account_id,
         capabilities_json, version, authorization_version,
         revoke_operation_id, created_at, updated_at
  FROM connections
`

function invalidInput(detail) {
  throw new ApiError(422, 'INVALID_INPUT', detail)
}

function requirePositiveVersion(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) invalidInput(`${field} 须为正整数。`)
}

function normalizeChannel(channel) {
  if (typeof channel !== 'string' || !channels.has(channel)) {
    invalidInput('channel 仅支持 wecom 或 wechat。')
  }
  return channel
}

function normalizeLabel(label) {
  if (typeof label !== 'string') invalidInput('label 须为文本。')
  const normalized = label.trim()
  const length = Array.from(normalized).length
  if (length < 1 || length > 40 || normalized.includes('\0')) {
    invalidInput('label 长度须为 1 至 40 个有效字符。')
  }
  return normalized
}

function normalizeProviderAccountId(providerAccountId) {
  if (typeof providerAccountId !== 'string'
      || !providerAccountId.trim()
      || providerAccountId.includes('\0')
      || Array.from(providerAccountId).length > 256) {
    invalidInput('providerAccountId 须为 1 至 256 个字符。')
  }
  return providerAccountId
}

function normalizeCapabilities(capabilities) {
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    invalidInput('capabilities 须为对象。')
  }

  const suppliedNames = Object.keys(capabilities)
  if (suppliedNames.some(name => !capabilityNames.includes(name))) {
    invalidInput('capabilities 包含未知能力。')
  }

  return Object.fromEntries(capabilityNames.map(name => {
    const state = Object.hasOwn(capabilities, name) ? capabilities[name] : 'unverified'
    if (!capabilityStates.has(state)) invalidInput(`capabilities.${name} 状态无效。`)
    return [name, state]
  }))
}

function hasConnectionPermission(membership) {
  const permissions = JSON.parse(membership.permissions_json)
  return Array.isArray(permissions) && permissions.includes('connections:manage')
}

function connectionView(row) {
  const view = {
    id: row.id,
    channel: row.channel,
    label: row.label,
    status: row.status,
    version: row.version,
    authorizationVersion: row.authorization_version,
    capabilities: JSON.parse(row.capabilities_json),
    updatedAt: new Date(row.updated_at).toISOString(),
  }
  if (row.revoke_operation_id) view.operationId = row.revoke_operation_id
  return view
}

function requireConnection(db, workspaceId, connectionId) {
  const row = db.prepare(`${selectConnection} WHERE id = ? AND workspace_id = ?`)
    .get(connectionId, workspaceId)
  if (!row) throw notFound()
  return row
}

function connectionUniqueConflict(error) {
  return error?.code === 'ERR_SQLITE_ERROR'
    && (error.errcode & 0xff) === 19
    && /connections\.channel, connections\.provider_account_id/iu.test(error.message)
}

function bindingConflict(detail = '此渠道账号已绑定到其他连接或工作区。') {
  throw new ApiError(409, 'BINDING_CONFLICT', detail)
}

export function createConnectionService(db, {
  requireMember,
  paginate,
  idempotentCreate,
  recordAudit,
  recordVerifiedReferences,
  now = Date.now,
}) {
  if (typeof requireMember !== 'function'
      || typeof paginate !== 'function'
      || typeof idempotentCreate !== 'function'
      || typeof recordAudit !== 'function'
      || typeof now !== 'function') {
    throw new TypeError('连接服务依赖项不完整。')
  }

  const insertConnection = db.prepare(`
    INSERT INTO connections (
      id, workspace_id, channel, label, status, provider_account_id,
      capabilities_json, version, authorization_version, revoke_operation_id,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'binding_pending', NULL, ?, 1, 1, NULL, ?, ?)
  `)

  const updateConnection = db.prepare(`
    UPDATE connections
    SET status = ?, version = version + 1, authorization_version = authorization_version + 1,
        revoke_operation_id = ?, updated_at = ?
    WHERE id = ? AND workspace_id = ? AND version = ?
  `)
  const liveProviderBinding = db.prepare(`
    SELECT id FROM connections
    WHERE channel = ? AND provider_account_id = ? AND status <> 'revoked'
      AND id <> ?
    LIMIT 1
  `)

  return {
    list(userId, workspaceId, query) {
      requireMember(userId, workspaceId)
      const page = paginate(query, ['connections', userId, workspaceId])
      const afterClause = page.after ? 'AND (updated_at, id) < (?, ?)' : ''
      const parameters = page.after
        ? [workspaceId, page.after[0], page.after[1], page.limit + 1]
        : [workspaceId, page.limit + 1]
      const rows = db.prepare(`
        ${selectConnection}
        WHERE workspace_id = ? ${afterClause}
        ORDER BY updated_at DESC, id DESC
        LIMIT ?
      `).all(...parameters)

      return page.page(
        rows,
        row => [row.updated_at, row.id],
        connectionView,
      )
    },

    create(userId, workspaceId, key, input) {
      const body = {
        channel: normalizeChannel(input?.channel),
        label: normalizeLabel(input?.label),
      }

      return inWriteTransaction(db, () => {
        requireMember(userId, workspaceId, { permission: 'connections:manage' })
        const result = idempotentCreate({
          userId,
          workspaceScope: workspaceId,
          operation: 'connection.create',
          key,
          body,
          create() {
            const id = randomUUID()
            const timestamp = now()
            insertConnection.run(
              id,
              workspaceId,
              body.channel,
              body.label,
              JSON.stringify(Object.fromEntries(capabilityNames.map(name => [name, 'unverified']))),
              timestamp,
              timestamp,
            )
            return id
          },
          read(id) {
            const row = requireConnection(db, workspaceId, id)
            return connectionView(row)
          },
        })

        if (!result.replayed) {
          recordAudit({
            workspaceId,
            actorUserId: userId,
            action: 'connection.created',
            subjectId: result.view.id,
            details: { channel: body.channel, status: 'binding_pending' },
          })
        }
        return result
      })
    },

    change(userId, workspaceId, connectionId, input) {
      const { expectedVersion, action } = input ?? {}
      requirePositiveVersion(expectedVersion, 'expectedVersion')
      if (!['enable', 'disable', 'revoke'].includes(action)) invalidInput('action 无效。')

      return inWriteTransaction(db, () => {
        const membership = requireMember(userId, workspaceId)
        const current = requireConnection(db, workspaceId, connectionId)
        if (!hasConnectionPermission(membership)) throw forbidden()
        checkVersion(expectedVersion, current.version)

        if (action === 'enable') {
          throw new ApiError(409, 'CAPABILITY_UNAVAILABLE', '启用连接须先通过 Gateway 和 M1 能力验证。')
        }

        if (action === 'disable' && current.status === 'disabled') {
          return { view: connectionView(current), statusCode: 200 }
        }
        if (action === 'revoke' && current.status === 'revoked') {
          return { view: connectionView(current), statusCode: 200 }
        }
        if (action === 'revoke' && current.status === 'revoking') {
          return { view: connectionView(current), statusCode: 202 }
        }

        if (current.status === 'revoked' || current.status === 'revoking') {
          throw new ApiError(409, 'BINDING_CONFLICT', '当前连接状态不支持此操作。')
        }

        const timestamp = now()
        let nextStatus
        let operationId = null
        let statusCode = 200

        if (action === 'disable') {
          nextStatus = 'disabled'
        } else if (current.provider_account_id === null) {
          nextStatus = 'revoked'
        } else {
          nextStatus = 'revoking'
          operationId = randomUUID()
          statusCode = 202
        }

        const updated = updateConnection.run(
          nextStatus,
          operationId,
          timestamp,
          connectionId,
          workspaceId,
          expectedVersion,
        )
        if (updated.changes !== 1) {
          const latest = requireConnection(db, workspaceId, connectionId)
          throw new ApiError(409, 'VERSION_CONFLICT', '连接已更新，请重新读取。', {
            currentVersion: latest.version,
          })
        }

        recordAudit({
          workspaceId,
          actorUserId: userId,
          action: nextStatus === 'disabled'
            ? 'connection.disabled'
            : nextStatus === 'revoked' ? 'connection.revoked' : 'connection.revocation_started',
          subjectId: connectionId,
          details: {
            previousStatus: current.status,
            status: nextStatus,
            authorizationVersion: current.authorization_version + 1,
          },
        })

        return {
          view: connectionView(requireConnection(db, workspaceId, connectionId)),
          statusCode,
        }
      })
    },

    recordVerifiedBinding(connectionId, { authorizationVersion, providerAccountId, capabilities, conversations, senders }) {
      requirePositiveVersion(authorizationVersion, 'authorizationVersion')
      const accountId = normalizeProviderAccountId(providerAccountId)
      const capabilitySummary = normalizeCapabilities(capabilities)
      const saveReferences = () => {
        if (conversations === undefined && senders === undefined) return
        if (!recordVerifiedReferences) throw new TypeError('连接核验须配置来源引用登记。')
        recordVerifiedReferences(connectionId, { authorizationVersion, providerAccountId: accountId, conversations, senders })
      }

      try {
        return inWriteTransaction(db, () => {
          const current = db.prepare(`${selectConnection} WHERE id = ?`).get(connectionId)
          if (!current) throw new ApiError(404, 'NOT_FOUND', '连接不存在。')
          if (current.authorization_version !== authorizationVersion) {
            throw new ApiError(409, 'AUTHORIZATION_CHANGED', '连接授权已变更，拒绝旧绑定结果。')
          }
          if (current.provider_account_id !== null && current.provider_account_id !== accountId) {
            bindingConflict('此连接的渠道账号不可更换。')
          }
          if (current.status === 'revoked' || current.status === 'revoking') {
            throw new ApiError(409, 'AUTHORIZATION_CHANGED', '连接已停止，拒绝绑定结果。')
          }

          if (current.provider_account_id === null && current.status !== 'binding_pending') {
            throw new ApiError(409, 'AUTHORIZATION_CHANGED', '此连接不再等待绑定。')
          }

          const currentCapabilities = JSON.parse(current.capabilities_json)
          const capabilitiesUnchanged = currentCapabilities
            && typeof currentCapabilities === 'object'
            && !Array.isArray(currentCapabilities)
            && Object.keys(currentCapabilities).length === capabilityNames.length
            && capabilityNames.every(name => currentCapabilities[name] === capabilitySummary[name])
          if (current.provider_account_id === accountId && capabilitiesUnchanged) {
            saveReferences()
            return connectionView(current)
          }

          const duplicate = liveProviderBinding.get(current.channel, accountId, connectionId)
          if (duplicate) bindingConflict()

          const nextStatus = current.provider_account_id === null ? 'disabled' : current.status
          const timestamp = now()
          const updated = db.prepare(`
            UPDATE connections
            SET provider_account_id = ?, capabilities_json = ?, status = ?,
                version = version + 1, updated_at = ?
            WHERE id = ? AND authorization_version = ? AND version = ?
          `).run(
            accountId,
            JSON.stringify(capabilitySummary),
            nextStatus,
            timestamp,
            connectionId,
            authorizationVersion,
            current.version,
          )

          if (updated.changes !== 1) {
            throw new ApiError(409, 'AUTHORIZATION_CHANGED', '连接授权已变更，拒绝旧绑定结果。')
          }

          saveReferences()
          recordAudit({
            workspaceId: current.workspace_id,
            actorUserId: null,
            action: 'connection.binding_verified',
            subjectId: connectionId,
            details: { status: nextStatus },
          })
          return connectionView(db.prepare(`${selectConnection} WHERE id = ?`).get(connectionId))
        })
      } catch (error) {
        if (connectionUniqueConflict(error)) bindingConflict()
        throw error
      }
    },
  }
}

import { randomUUID } from 'node:crypto'
import { ApiError, checkVersion, forbidden, notFound } from './problem.mjs'
import { inWriteTransaction } from '../storage/sqlite.mjs'
import { formatTimestamp, isProviderId } from '../core/validation.mjs'

const channels = new Set(['wecom', 'wechat'])
const capabilityNames = ['intake', 'query', 'reply', 'group', 'media', 'proactive']
const capabilityStates = new Set(['unverified', 'available', 'conditional', 'unavailable'])
const gatewayStates = new Set(['bound', 'online', 'offline', 'expired', 'revocation_confirmed'])

const selectConnection = `
  SELECT id, workspace_id, channel, label, status, provider_account_id,
         capabilities_json, version, authorization_version,
         gateway_state, gateway_version, gateway_plugin_version, intake_authorized_at,
         revoke_operation_id, revoke_started_at, revoke_requested_by, updated_at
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
  if (!isProviderId(providerAccountId)) invalidInput('providerAccountId 须为 1 至 256 个字符。')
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

export function activeCapability(capabilities, name) {
  return ['available', 'conditional'].includes(capabilities?.[name])
}

function readGatewayVersion(value, field) {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() || [...value].length > 128
      || /[\u0000-\u001f\u007f]/u.test(value)) invalidInput(`${field} 须为有效的版本标识。`)
  return value
}

function bridgeState(row) {
  return { connectionId: row.id, status: row.status, authorizationVersion: row.authorization_version }
}

function authorizationChanged() {
  return new ApiError(409, 'AUTHORIZATION_CHANGED', '连接授权已变更，请重新读取。')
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
  isBridgeConfigured = () => false,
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
        revoke_operation_id = ?, revoke_started_at = ?, revoke_requested_by = ?,
        gateway_state = CASE WHEN ? = 'enabled' THEN gateway_state ELSE NULL END,
        intake_authorized_at = ?, updated_at = ?
    WHERE id = ? AND workspace_id = ? AND version = ?
  `)
  const getConnection = db.prepare(`${selectConnection} WHERE id = ?`)
  const liveProviderBinding = db.prepare(`
    SELECT id FROM connections
    WHERE channel = ? AND provider_account_id = ? AND status <> 'revoked'
      AND id <> ?
    LIMIT 1
  `)
  const hasIntakeConversation = db.prepare(`
    SELECT 1 FROM conversation_access
    WHERE workspace_id = ? AND connection_id = ? AND allow_intake = 1
      AND (type = 'direct' OR ? = 1) LIMIT 1
  `)
  const hasMappedMember = db.prepare(`
    SELECT 1 FROM sender_mappings sm
    JOIN memberships m ON m.workspace_id = sm.workspace_id AND m.user_id = sm.member_user_id
    JOIN users u ON u.id = m.user_id
    WHERE sm.workspace_id = ? AND sm.connection_id = ? AND m.status = 'active' AND u.status = 'active' LIMIT 1
  `)
  const persistObservation = db.prepare(`
    UPDATE connections
    SET provider_account_id = ?, capabilities_json = ?, status = ?, gateway_state = ?, gateway_version = ?,
        gateway_plugin_version = ?, intake_authorized_at = ?, authorization_version = ?, version = version + 1, updated_at = ?
    WHERE id = ?
  `)
  const finishRevocation = db.prepare(`
    UPDATE connections SET status = 'revoked', gateway_state = 'revocation_confirmed',
      gateway_version = ?, gateway_plugin_version = ?, version = version + 1, updated_at = ? WHERE id = ?
  `)

  function verifyBinding(connectionId, { authorizationVersion, providerAccountId, capabilities, conversations, senders }, report) {
    requirePositiveVersion(authorizationVersion, 'authorizationVersion')
    const accountId = normalizeProviderAccountId(providerAccountId)
    const capabilitySummary = normalizeCapabilities(capabilities)
    const nextCapabilities = JSON.stringify(capabilitySummary)

    try {
      return inWriteTransaction(db, () => {
        const current = getConnection.get(connectionId)
        if (!current) throw notFound()
        if (current.authorization_version !== authorizationVersion) throw authorizationChanged()
        if (current.provider_account_id !== null && current.provider_account_id !== accountId) {
          bindingConflict('此连接的渠道账号不可更换。')
        }

        const observation = report?.state ?? current.gateway_state
        if (report?.state === 'revocation_confirmed') {
          if (conversations?.length || senders?.length) invalidInput('撤销确认无需来源引用。')
          if (current.status === 'revoked' && current.gateway_state === 'revocation_confirmed') return current
          if (current.status !== 'revoking' || !current.provider_account_id) throw authorizationChanged()
          finishRevocation.run(report.gatewayVersion, report.pluginVersion, now(), connectionId)
          recordAudit({ workspaceId: current.workspace_id, action: 'connection.revoked', subjectId: connectionId,
            details: { authorizationVersion } })
          return getConnection.get(connectionId)
        }

        if (current.status === 'revoked' || current.status === 'revoking') throw authorizationChanged()
        const newBinding = current.provider_account_id === null
        if (newBinding) {
          if (!['binding_pending', 'disabled'].includes(current.status) || ['expired', 'offline'].includes(observation)) {
            throw authorizationChanged()
          }
          if (liveProviderBinding.get(current.channel, accountId, connectionId)) bindingConflict()
        }

        const gatewayVersion = report?.gatewayVersion ?? current.gateway_version
        const pluginVersion = report?.pluginVersion ?? current.gateway_plugin_version
        const versionsChanged = gatewayVersion !== current.gateway_version || pluginVersion !== current.gateway_plugin_version
        const currentCapabilities = JSON.parse(current.capabilities_json)
        const capabilitiesChanged = Object.keys(currentCapabilities ?? {}).length !== capabilityNames.length
          || capabilityNames.some(name => currentCapabilities?.[name] !== capabilitySummary[name])
        let status = current.status
        if (observation === 'expired') status = 'expired'
        else if (newBinding || (report?.state === 'online' && current.status === 'expired')) status = 'disabled'
        else if (report && current.status === 'enabled' && (observation !== 'online' || versionsChanged
            || !activeCapability(capabilitySummary, 'intake'))) status = 'disabled'

        const invalidatesAuthorization = (status === 'expired' && current.status !== 'expired')
          || (current.status === 'enabled' && (status !== 'enabled' || capabilitiesChanged))
        const nextAuthorizationVersion = authorizationVersion + Number(invalidatesAuthorization)
        const changed = newBinding || status !== current.status || capabilitiesChanged || versionsChanged
          || observation !== current.gateway_state
        if (changed) {
          persistObservation.run(accountId, nextCapabilities, status, observation, gatewayVersion, pluginVersion,
            status === 'enabled' ? current.intake_authorized_at : null, nextAuthorizationVersion, now(), connectionId)
        }

        if (conversations !== undefined || senders !== undefined) {
          if (!recordVerifiedReferences) throw new TypeError('连接核验须配置来源引用登记。')
          recordVerifiedReferences(connectionId, {
            authorizationVersion: nextAuthorizationVersion, providerAccountId: accountId, conversations, senders,
          })
        }
        if (!changed) return current
        recordAudit({
          workspaceId: current.workspace_id,
          action: newBinding || !report ? 'connection.binding_verified' : 'connection.gateway_state_changed',
          subjectId: connectionId,
          details: { status, previousStatus: current.status, authorizationVersion: nextAuthorizationVersion },
        })
        return getConnection.get(connectionId)
      })
    } catch (error) {
      if (connectionUniqueConflict(error)) bindingConflict()
      throw error
    }
  }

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

        if (action === 'enable') {
          const capabilities = JSON.parse(current.capabilities_json)
          const groupAllowed = current.channel === 'wecom' && activeCapability(capabilities, 'group')
          if (!isBridgeConfigured(connectionId) || !current.provider_account_id || current.gateway_state !== 'online'
              || !activeCapability(capabilities, 'intake')
              || !hasIntakeConversation.get(workspaceId, connectionId, Number(groupAllowed))
              || !hasMappedMember.get(workspaceId, connectionId)) {
            throw new ApiError(409, 'CAPABILITY_UNAVAILABLE', '启用连接须先核验 Gateway 在线、收件会话和发送者映射。')
          }
          if (current.status === 'enabled') return { view: connectionView(current), statusCode: 200 }
          if (current.status !== 'disabled') throw authorizationChanged()
          nextStatus = 'enabled'
        } else if (action === 'disable') {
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
          operationId ? timestamp : null,
          operationId ? userId : null,
          nextStatus,
          nextStatus === 'enabled' ? timestamp : null,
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
          action: nextStatus === 'revoking' ? 'connection.revocation_started' : `connection.${nextStatus}`,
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

    recordVerifiedBinding(connectionId, input) {
      return connectionView(verifyBinding(connectionId, input))
    },

    getGatewayState(connectionId) {
      const connection = getConnection.get(connectionId)
      if (!connection) throw notFound()
      return bridgeState(connection)
    },

    reportGatewayState(connectionId, input) {
      if (!gatewayStates.has(input.observedState)) invalidInput('observedState 无效。')
      return bridgeState(verifyBinding(connectionId, input, {
        state: input.observedState,
        gatewayVersion: readGatewayVersion(input.gatewayVersion, 'gatewayVersion'),
        pluginVersion: readGatewayVersion(input.pluginVersion, 'pluginVersion'),
      }))
    },

    getRevocation(userId, workspaceId, operationId) {
      const member = requireMember(userId, workspaceId)
      const row = db.prepare(`${selectConnection} WHERE workspace_id = ? AND revoke_operation_id = ?`).get(workspaceId, operationId)
      if (!row || (row.revoke_requested_by !== userId && !hasConnectionPermission(member))) throw notFound()
      const complete = row.status === 'revoked'
      return {
        id: operationId,
        type: 'connection_revoke',
        state: complete ? 'succeeded' : 'running',
        createdAt: formatTimestamp(row.revoke_started_at),
        updatedAt: formatTimestamp(row.updated_at),
        statusUrl: `/api/v1/workspaces/${workspaceId}/operations/${operationId}`,
        result: complete ? { connectionId: row.id, status: row.status } : null,
        problem: null,
      }
    },
  }
}

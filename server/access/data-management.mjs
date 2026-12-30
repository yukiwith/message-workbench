import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { formatTimestamp } from '../core/validation.mjs'
import { createDataRetention } from '../storage/data-retention.mjs'
import { inWriteTransaction, isStorageEnvironmentError } from '../storage/sqlite.mjs'
import { ApiError, checkVersion, forbidden, notFound } from './problem.mjs'

const confirmationLifetime = 5 * 60 * 1000
const downloadLifetime = 15 * 60 * 1000
const operationLifetime = 30 * 24 * 60 * 60 * 1000

const failures = {
  AUTHORIZATION_CHANGED: [409, '工作区数据授权已变更，请重新操作。'],
  VERSION_CONFLICT: [409, '工作区设置已变更，请核对名称后重新确认。'],
  SOURCE_CLEARED: [409, '工作区记录已清除，请重新申请导出。'],
  INTERNAL_ERROR: [500, '工作台无法完成此数据操作。'],
}

function confirmationHash(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token)) {
    throw new ApiError(403, 'REAUTH_REQUIRED', '请重新验证登录口令以确认此操作。')
  }
  return createHash('sha256').update(token).digest('hex')
}

function* allPages(read) {
  let cursor
  do {
    const { items, nextCursor } = read({ cursor, limit: 100 })
    yield* items
    cursor = nextCursor ?? undefined
  } while (cursor)
}

export function createDataManagement(db, {
  requireMember, recordAudit, idempotentCreate, expireRequests, messages, disclosures,
  hasHistoricalBackups = () => false, now = Date.now,
}) {
  const retention = createDataRetention(db, { recordAudit, now })
  const addConfirmation = db.prepare(`
    INSERT INTO data_confirmations (token_hash, session_hash, workspace_id, membership_version, purpose, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  const takeConfirmation = db.prepare(`
    DELETE FROM data_confirmations WHERE token_hash = ? AND session_hash = ?
      AND workspace_id = ? AND membership_version = ? AND purpose = ? AND expires_at > ?
  `)
  const addOperation = db.prepare(`
    INSERT INTO data_operations (id, workspace_id, actor_user_id, type, membership_version,
      workspace_version, session_hash, confirmation_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const readOperation = db.prepare('SELECT * FROM data_operations WHERE workspace_id = ? AND id = ?')
  const readLatestOperation = db.prepare(`
    SELECT * FROM data_operations
    WHERE workspace_id = ? AND actor_user_id = ? AND membership_version = ? AND type = ?
    ORDER BY sequence DESC LIMIT 1
  `)
  const pendingOperation = db.prepare("SELECT * FROM data_operations WHERE state = 'queued' ORDER BY sequence LIMIT 1")
  const setResult = db.prepare("UPDATE data_operations SET state = 'succeeded', result_json = ?, updated_at = ? WHERE id = ?")
  const setFailure = db.prepare('UPDATE data_operations SET state = ?, failure_code = ?, updated_at = ? WHERE id = ?')
  const storeFile = db.prepare('INSERT INTO data_exports (operation_id, payload, expires_at) VALUES (?, ?, ?)')
  const fileExists = db.prepare('SELECT 1 FROM data_exports WHERE operation_id = ? AND expires_at > ?')
  const readFile = db.prepare('SELECT payload FROM data_exports WHERE operation_id = ? AND expires_at > ?')
  const expireFiles = db.prepare('DELETE FROM data_exports WHERE expires_at <= ?')
  const expireConfirmations = db.prepare('DELETE FROM data_confirmations WHERE expires_at <= ?')
  const expireOperations = db.prepare(`
    DELETE FROM data_operations WHERE state <> 'queued' AND updated_at <= ?
  `)

  function requirePermission(userId, workspaceId) {
    return requireMember(userId, workspaceId, { permission: 'data:manage' })
  }

  function dataMember(userId, workspaceId) {
    try {
      return requirePermission(userId, workspaceId)
    } catch (error) {
      if (error instanceof ApiError && [403, 404].includes(error.statusCode)) return null
      throw error
    }
  }

  function operationView(op, userId, member) {
    const statusUrl = `/api/v1/workspaces/${op.workspace_id}/operations/${op.id}`
    let result = op.result_json ? JSON.parse(op.result_json) : null
    if (op.type === 'data_export' && result) {
      const ownsExport = op.actor_user_id === userId && op.membership_version === member.membership_version
      result = ownsExport ? {
        ...result,
        downloadUrl: fileExists.get(op.id, now()) ? `/api/v1/workspaces/${op.workspace_id}/data-exports/${op.id}/download` : null,
      } : null
    }
    let problem = null
    if (op.failure_code) {
      const [status, detail] = failures[op.failure_code]
      problem = {
        type: `urn:message-workbench:problem:${op.failure_code.toLowerCase().replaceAll('_', '-')}`,
        status, code: op.failure_code, detail, traceId: op.id, retryable: false,
      }
    }
    return {
      id: op.id, type: op.type, state: op.state, createdAt: formatTimestamp(op.created_at),
      updatedAt: formatTimestamp(op.updated_at), statusUrl, result, problem,
    }
  }

  function exportData(op, member, timestamp) {
    const userId = op.actor_user_id
    const workspaceId = op.workspace_id
    const canReadDisclosures = JSON.parse(member.permissions_json).includes('items:disclose')
    const records = []
    for (const { id } of allPages(query => messages.list(userId, workspaceId, query))) {
      const record = messages.get(userId, workspaceId, id)
      record.history = [...allPages(query => messages.history(userId, workspaceId, id, query))]
      if (canReadDisclosures && record.item) {
        record.disclosures = [...allPages(query => disclosures.list(userId, workspaceId, record.item.id, query))]
      }
      records.push(record)
    }

    const exportedAt = formatTimestamp(timestamp)
    const expiresAt = now() + downloadLifetime
    const json = JSON.stringify({
      version: 1, exportedAt, workspace: { id: workspaceId, name: member.name, timeZone: member.time_zone }, records,
    })
    storeFile.run(op.id, json, expiresAt)
    const recordCount = records.length
    recordAudit({ workspaceId, actorUserId: userId, subjectId: op.id, action: 'data.export', details: { recordCount } })
    return { recordCount, expiresAt: formatTimestamp(expiresAt) }
  }

  return {
    requirePermission,

    confirm(session, workspaceId, purpose) {
      if (!db.isTransaction) throw new Error('确认凭证须在口令复验事务签发。')
      const member = requirePermission(session.user.id, workspaceId)
      const confirmationToken = randomBytes(32).toString('base64url')
      const timestamp = now()
      const expiresAt = timestamp + confirmationLifetime
      expireConfirmations.run(timestamp)
      addConfirmation.run(confirmationHash(confirmationToken), session.tokenHash, workspaceId,
        member.membership_version, purpose, expiresAt)
      return { confirmationToken, expiresAt: formatTimestamp(expiresAt) }
    },

    createOperation(session, workspaceId, type, key, token, body) {
      const { id: userId } = session.user
      return inWriteTransaction(db, () => {
        const member = requirePermission(userId, workspaceId)
        const hash = confirmationHash(token)
        // Use the contract's field order regardless of how a caller encoded the JSON keys.
        const normalized = type === 'data_purge' ? { scope: body.scope, confirmName: body.confirmName } : { format: body.format }
        return idempotentCreate({
          userId, workspaceScope: workspaceId, operation: type, key, body: normalized,
          create() {
            const timestamp = now()
            if (takeConfirmation.run(hash, session.tokenHash, workspaceId,
              member.membership_version, type, timestamp).changes !== 1) {
              throw new ApiError(403, 'REAUTH_REQUIRED', '确认凭证已失效，请重新验证登录口令。')
            }
            if (type === 'data_purge' && normalized.confirmName !== member.name) {
              throw new ApiError(422, 'INVALID_INPUT', '请输入完整且一致的当前工作区名称。')
            }
            const id = randomUUID()
            addOperation.run(id, workspaceId, userId, type, member.membership_version, member.version,
              session.tokenHash, hash, timestamp, timestamp)
            return id
          },
          read(id) {
            const op = readOperation.get(workspaceId, id)
            if (op?.confirmation_hash !== hash || op.session_hash !== session.tokenHash) {
              throw new ApiError(403, 'REAUTH_REQUIRED', '重试须使用这次操作原有的确认凭证。')
            }
            return operationView(op, userId, member)
          },
        })
      })
    },

    getOperation(userId, workspaceId, id) {
      const op = readOperation.get(workspaceId, id)
      if (!op) return null
      const member = dataMember(userId, workspaceId)
      if (!member) throw notFound()
      return operationView(op, userId, member)
    },

    latestOperations(userId, workspaceId) {
      const member = requirePermission(userId, workspaceId)
      function latest(type) {
        const operation = readLatestOperation.get(workspaceId, userId, member.membership_version, type)
        return operation ? operationView(operation, userId, member) : null
      }
      return { export: latest('data_export'), purge: latest('data_purge') }
    },

    download(userId, workspaceId, id) {
      return inWriteTransaction(db, () => {
        const op = readOperation.get(workspaceId, id)
        if (!op || op.type !== 'data_export' || op.actor_user_id !== userId) throw notFound()
        const member = dataMember(userId, workspaceId)
        if (!member || op.membership_version !== member.membership_version) throw notFound()
        const file = readFile.get(id, now())
        if (!file) throw notFound()
        recordAudit({ workspaceId, actorUserId: userId, action: 'data.download', subjectId: id })
        return file.payload
      })
    },

    deleteMessage(userId, workspaceId, messageId, { expectedVersion, expectedItemVersion }) {
      return inWriteTransaction(db, () => {
        const message = messages.get(userId, workspaceId, messageId)
        if (message.ownerUserId !== userId) throw forbidden()
        checkVersion(expectedVersion, message.version)
        checkVersion(expectedItemVersion, message.item?.version ?? null)

        const counts = retention.clearMessage(workspaceId, messageId, { timestamp: now() })
        if (!counts) throw notFound()
        recordAudit({
          workspaceId,
          actorUserId: userId,
          action: 'message.delete',
          subjectId: messageId,
          details: { scope: 'message', counts },
        })
      })
    },

    retentionStatus(userId, workspaceId) {
      requireMember(userId, workspaceId)
      return retention.status(userId, workspaceId)
    },

    expireStaging() {
      const timestamp = now()
      inWriteTransaction(db, () => {
        expireConfirmations.run(timestamp)
        expireFiles.run(timestamp)
        expireOperations.run(timestamp - operationLifetime)
        expireRequests(timestamp)
      })
    },

    sweepRetention: retention.sweep,

    processNext() {
      if (!pendingOperation.get()) return false
      return inWriteTransaction(db, () => {
        const op = pendingOperation.get()
        if (!op) return false
        const timestamp = now()
        const member = dataMember(op.actor_user_id, op.workspace_id)
        if (!member || member.membership_version !== op.membership_version) {
          setFailure.run('blocked', 'AUTHORIZATION_CHANGED', timestamp, op.id)
          return true
        }
        if (op.type === 'data_purge' && member.version !== op.workspace_version) {
          setFailure.run('blocked', 'VERSION_CONFLICT', timestamp, op.id)
          return true
        }

        db.exec('SAVEPOINT data_operation')
        try {
          const result = op.type === 'data_export' ? exportData(op, member, timestamp) : {
            ...retention.clear(op.workspace_id, { operationId: op.id, userId: op.actor_user_id, timestamp }),
            backupReviewRequired: hasHistoricalBackups(),
          }
          setResult.run(JSON.stringify(result), now(), op.id)
        } catch (error) {
          if (isStorageEnvironmentError(error)) throw error
          db.exec('ROLLBACK TO data_operation')
          setFailure.run('failed', 'INTERNAL_ERROR', now(), op.id)
          console.error(`工作区数据操作失败 ${op.id}（${error.code ?? error.name}）`)
        }
        db.exec('RELEASE data_operation')
        return true
      })
    },
  }
}

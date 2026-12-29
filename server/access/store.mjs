import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { MaintenanceError } from '../storage/migrate.mjs'
import { ApiError } from './problem.mjs'

const cursorLifetime = 30 * 60 * 1000
const idempotencyLifetime = 30 * 24 * 60 * 60 * 1000
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu
const cursorPattern = /^([\w-]{1,900})\.([\w-]{43})$/u

function invalidCursor() {
  return new ApiError(400, 'INVALID_CURSOR', '分页位置已失效，请从第一页重新读取。')
}

export function normalizeIdempotencyKey(value) {
  if (typeof value !== 'string' || value.length !== 36 || !uuidPattern.test(value)) {
    throw new ApiError(422, 'INVALID_INPUT', 'Idempotency-Key 须为 UUID。')
  }
  return value.toLowerCase()
}

export function createAccessStore(db, now = Date.now) {
  const { cursor_key: key } = db.prepare('SELECT cursor_key FROM workbench_instance WHERE singleton = 1').get()
  if (!/^[0-9a-f]{64}$/u.test(key)) throw new MaintenanceError('无法读取本机访问配置。')
  const secret = Buffer.from(key, 'hex')
  const sign = payload => createHmac('sha256', secret).update(payload).digest('base64url')

  const clearExpired = db.prepare('DELETE FROM request_idempotency WHERE expires_at <= ?')
  const findRequest = db.prepare(`
    SELECT request_hash, resource_id FROM request_idempotency
    WHERE user_id = ? AND workspace_scope = ? AND operation = ? AND request_key = ?
  `)
  const saveRequest = db.prepare('INSERT INTO request_idempotency VALUES (?, ?, ?, ?, ?, ?, ?)')
  const audit = db.prepare(`
    INSERT INTO audit_events (workspace_id, actor_user_id, action, subject_id, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)

  function cursorPosition(cursor, scope) {
    const parts = cursorPattern.exec(cursor)
    if (!parts) throw invalidCursor()
    const [, payload, signature] = parts
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(payload)))) throw invalidCursor()
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (data.expiresAt <= now() || JSON.stringify(data.scope) !== JSON.stringify(scope)) throw invalidCursor()
    return data.position
  }

  return {
    expireRequests(timestamp) {
      clearExpired.run(timestamp)
    },

    bridgeDigest(purpose, values) {
      return sign(JSON.stringify(['bridge/v1', purpose, ...values]))
    },

    paginate({ limit: inputLimit, cursor }, scope) {
      const limit = inputLimit == null ? 20 : Number(inputLimit)
      const after = cursor === undefined ? null : cursorPosition(cursor, scope)
      return {
        limit,
        after,
        page(rows, positionOf, viewOf) {
          const visible = rows.slice(0, limit)
          let nextCursor = null
          if (rows.length > limit) {
            const data = { scope, position: positionOf(visible.at(-1)), expiresAt: now() + cursorLifetime }
            const payload = Buffer.from(JSON.stringify(data)).toString('base64url')
            nextCursor = `${payload}.${sign(payload)}`
          }
          return { items: visible.map(viewOf), nextCursor }
        },
      }
    },

    // The caller checks current authorization and creates the resource in the same write transaction.
    idempotentCreate({ userId, workspaceScope, operation, key: requestKey, body, create, read }) {
      const timestamp = now()
      const request = [userId, workspaceScope, operation, normalizeIdempotencyKey(requestKey)]
      const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex')
      clearExpired.run(timestamp)
      const prior = findRequest.get(...request)
      if (prior) {
        if (prior.request_hash !== hash) {
          throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '同一提交键已用于不同内容。')
        }
        return { view: read(prior.resource_id), replayed: true }
      }

      const id = create()
      saveRequest.run(...request, hash, id, timestamp + idempotencyLifetime)
      return { view: read(id), replayed: false }
    },

    recordAudit({ workspaceId = null, actorUserId = null, action, subjectId, details = {} }) {
      return audit.run(workspaceId, actorUserId, action, subjectId, JSON.stringify(details), now()).lastInsertRowid
    },
  }
}

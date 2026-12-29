import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { ApiError } from './problem.mjs'
import { isValidPassword, normalizeUsername, verifyPassword } from './password.mjs'
import { inWriteTransaction } from '../storage/sqlite.mjs'

const IDLE_TIMEOUT_MS = 30 * 60 * 1000
const ABSOLUTE_TIMEOUT_MS = 12 * 60 * 60 * 1000
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const ACCOUNT_ATTEMPT_LIMIT = 5
const INSTANCE_ATTEMPT_LIMIT = 60
const MAX_PARALLEL_PASSWORD_CHECKS = 2

function normalizedUsername(value) {
  const username = normalizeUsername(value)
  if (!username) throw new ApiError(422, 'INVALID_INPUT', '账号或口令格式无效。')
  return username
}

function validatePasswordInput(value) {
  if (!isValidPassword(value)) throw new ApiError(422, 'INVALID_INPUT', '账号或口令格式无效。')
}

function usernameKey(username) {
  return createHash('sha256').update(username).digest('hex')
}

function tokenDigest(token) {
  return createHash('sha256').update(token).digest('hex')
}

function cookieToken(cookie, cookieName) {
  if (typeof cookie !== 'string') return null
  let matchingCookieCount = 0
  let matchingToken = null
  for (const entry of cookie.split(';')) {
    const separator = entry.indexOf('=')
    if (separator < 0 || entry.slice(0, separator).trim() !== cookieName) continue
    const token = entry.slice(separator + 1).trim()
    matchingCookieCount += 1
    matchingToken = /^[A-Za-z0-9_-]{43}$/u.test(token) ? token : null
  }
  return matchingCookieCount === 1 ? matchingToken : null
}

function csrfFor(token, instanceId) {
  return createHmac('sha256', token).update(instanceId).digest('base64url')
}

function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const leftBytes = Buffer.from(left)
  const rightBytes = Buffer.from(right)
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes)
}

function loginRequired() {
  return new ApiError(401, 'LOGIN_REQUIRED', '请先登录。')
}

function invalidCredentials() {
  return new ApiError(401, 'INVALID_CREDENTIALS', '账号或口令无效。')
}

function rateLimited(oldestAttempt, now) {
  const retryAfter = Math.max(1, Math.ceil((oldestAttempt + LOGIN_WINDOW_MS - now) / 1000))
  return new ApiError(429, 'RATE_LIMITED', '登录尝试过于频繁，请稍后重试。', { retryAfter, retryable: true })
}

export function createSessionService(db, { now = Date.now } = {}) {
  const instance = db.prepare('SELECT id FROM workbench_instance WHERE singleton = 1').get()
  if (!instance || !/^[A-Za-z0-9_-]{1,128}$/u.test(instance.id)) {
    throw new ApiError(503, 'MAINTENANCE', '本机工作台尚未完成初始化。', { retryable: true })
  }

  const instanceId = instance.id
  const cookieName = `wb_session_${instanceId}`
  const userByName = db.prepare(`
    SELECT id, username, password_hash, status FROM users WHERE username = ?
  `)
  const userById = db.prepare(`
    SELECT id, username, password_hash, status FROM users WHERE id = ?
  `)
  const sessionByToken = db.prepare(`
    SELECT s.user_id, s.idle_expires_at, s.absolute_expires_at,
           u.username, u.status
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `)
  const deleteSession = db.prepare('DELETE FROM sessions WHERE token_hash = ?')
  const deleteExpiredSessions = db.prepare(`
    DELETE FROM sessions WHERE idle_expires_at <= ? OR absolute_expires_at <= ?
  `)
  const updateIdleExpiry = db.prepare('UPDATE sessions SET idle_expires_at = ? WHERE token_hash = ?')
  const insertSession = db.prepare(`
    INSERT INTO sessions (token_hash, user_id, created_at, idle_expires_at, absolute_expires_at)
    VALUES (?, ?, ?, ?, ?)
  `)
  const deleteOldAttempts = db.prepare('DELETE FROM login_attempts WHERE attempted_at <= ?')
  const globalAttemptCount = db.prepare(`
    SELECT COUNT(*) AS count, MIN(attempted_at) AS oldest
    FROM login_attempts WHERE attempted_at > ?
  `)
  const accountAttemptCount = db.prepare(`
    SELECT COUNT(*) AS count, MIN(attempted_at) AS oldest
    FROM login_attempts
    WHERE account_key = ? AND attempted_at > ? AND outcome IN ('pending', 'failed')
  `)
  const insertAttempt = db.prepare(`
    INSERT INTO login_attempts (account_key, attempted_at, outcome) VALUES (?, ?, 'pending')
  `)
  const finishAttempt = db.prepare('UPDATE login_attempts SET outcome = ? WHERE id = ? AND outcome = \'pending\'')

  let activePasswordChecks = 0
  const passwordCheckQueue = []

  async function withPasswordCheckSlot(work) {
    if (activePasswordChecks >= MAX_PARALLEL_PASSWORD_CHECKS) {
      await new Promise(resolve => passwordCheckQueue.push(resolve))
    } else {
      activePasswordChecks += 1
    }

    try {
      return await work()
    } finally {
      const next = passwordCheckQueue.shift()
      if (next) next()
      else activePasswordChecks -= 1
    }
  }

  function reserveAttempt(accountKey, timestamp, requiredSession = null) {
    return inWriteTransaction(db, () => {
      const cutoff = timestamp - LOGIN_WINDOW_MS
      deleteOldAttempts.run(cutoff)
      deleteExpiredSessions.run(timestamp, timestamp)

      if (requiredSession) {
        const currentSession = sessionByToken.get(requiredSession.tokenHash)
        if (!currentSession || currentSession.user_id !== requiredSession.userId
            || currentSession.status !== 'active') {
          throw loginRequired()
        }
      }

      const global = globalAttemptCount.get(cutoff)
      if (global.count >= INSTANCE_ATTEMPT_LIMIT) throw rateLimited(global.oldest, timestamp)

      const account = accountAttemptCount.get(accountKey, cutoff)
      if (account.count >= ACCOUNT_ATTEMPT_LIMIT) throw rateLimited(account.oldest, timestamp)

      return insertAttempt.run(accountKey, timestamp).lastInsertRowid
    })
  }

  function markAttemptFailed(attemptId) {
    inWriteTransaction(db, () => {
      if (finishAttempt.run('failed', attemptId).changes !== 1) {
        throw new Error('登录尝试状态已变化。')
      }
    })
  }

  function markAttemptSucceeded(attemptId) {
    inWriteTransaction(db, () => {
      if (finishAttempt.run('succeeded', attemptId).changes !== 1) {
        throw new Error('登录尝试状态已变化。')
      }
    })
  }

  async function verifyAttempt(attemptId, password, passwordHash, status) {
    let matches
    try {
      matches = await withPasswordCheckSlot(() => verifyPassword(password, passwordHash))
    } catch {
      markAttemptFailed(attemptId)
      throw new ApiError(503, 'MAINTENANCE', '口令校验暂时不可用，请稍后重试。', { retryable: true })
    }

    if (!matches || status !== 'active') {
      markAttemptFailed(attemptId)
      throw invalidCredentials()
    }
  }

  function setCookie(token, absoluteExpiresAt) {
    const expires = new Date(absoluteExpiresAt).toUTCString()
    return `${cookieName}=${token}; Path=/api/v1; HttpOnly; SameSite=Strict; Max-Age=43200; Expires=${expires}`
  }

  function clearCookie() {
    return `${cookieName}=; Path=/api/v1; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`
  }

  return {
    async login({ username: suppliedUsername, password, cookie } = {}) {
      const username = normalizedUsername(suppliedUsername)
      validatePasswordInput(password)
      const accountKey = usernameKey(username)
      const initialUser = userByName.get(username)
      const attemptId = reserveAttempt(accountKey, now())
      await verifyAttempt(attemptId, password, initialUser?.password_hash, initialUser?.status)

      const priorToken = cookieToken(cookie, cookieName)
      const priorTokenHash = priorToken ? tokenDigest(priorToken) : null
      const sessionToken = randomBytes(32).toString('base64url')
      const tokenHash = tokenDigest(sessionToken)
      const csrfToken = csrfFor(sessionToken, instanceId)
      const createdAt = now()
      const absoluteExpiresAt = createdAt + ABSOLUTE_TIMEOUT_MS
      const idleExpiresAt = Math.min(createdAt + IDLE_TIMEOUT_MS, absoluteExpiresAt)

      const user = inWriteTransaction(db, () => {
        const currentUser = userByName.get(username)
        if (!currentUser || currentUser.id !== initialUser.id
            || currentUser.status !== 'active' || currentUser.password_hash !== initialUser.password_hash) {
          finishAttempt.run('failed', attemptId)
          return null
        }

        if (finishAttempt.run('succeeded', attemptId).changes !== 1) {
          throw new Error('登录尝试状态已变化。')
        }
        if (priorTokenHash) deleteSession.run(priorTokenHash)
        insertSession.run(tokenHash, currentUser.id, createdAt, idleExpiresAt, absoluteExpiresAt)
        return { id: currentUser.id, username: currentUser.username }
      })

      if (!user) throw invalidCredentials()
      return {
        view: { user, csrfToken, expiresAt: new Date(idleExpiresAt).toISOString() },
        setCookie: setCookie(sessionToken, absoluteExpiresAt),
      }
    },

    async reauthenticate(context, password, onVerified) {
      if (typeof context?.tokenHash !== 'string' || typeof context.user?.id !== 'string') {
        throw loginRequired()
      }
      validatePasswordInput(password)
      if (typeof onVerified !== 'function') throw new TypeError('重新认证回调无效。')

      const initialUser = userById.get(context.user.id)
      if (!initialUser || initialUser.status !== 'active') throw loginRequired()
      const accountKey = usernameKey(initialUser.username)
      const attemptId = reserveAttempt(accountKey, now(), {
        tokenHash: context.tokenHash,
        userId: context.user.id,
      })
      await verifyAttempt(attemptId, password, initialUser.password_hash, initialUser.status)

      let callbackStarted = false
      try {
        const result = inWriteTransaction(db, () => {
          const timestamp = now()
          const currentSession = sessionByToken.get(context.tokenHash)
          if (!currentSession || currentSession.user_id !== context.user.id
              || currentSession.status !== 'active' || timestamp >= currentSession.idle_expires_at
              || timestamp >= currentSession.absolute_expires_at) {
            deleteSession.run(context.tokenHash)
            finishAttempt.run('succeeded', attemptId)
            return { error: loginRequired() }
          }

          const currentUser = userById.get(context.user.id)
          if (!currentUser || currentUser.status !== 'active'
              || currentUser.password_hash !== initialUser.password_hash) {
            finishAttempt.run('failed', attemptId)
            return { error: invalidCredentials() }
          }

          if (finishAttempt.run('succeeded', attemptId).changes !== 1) {
            throw new Error('登录尝试状态已变化。')
          }
          callbackStarted = true
          const value = onVerified()
          if (value && typeof value.then === 'function') {
            throw new TypeError('重新认证回调必须在当前事务中同步完成。')
          }
          return { value }
        })
        if (result.error) throw result.error
        return result.value
      } catch (error) {
        if (callbackStarted) markAttemptSucceeded(attemptId)
        throw error
      }
    },

    authenticate(cookie, { csrfRequired = false, csrfToken } = {}) {
      const token = cookieToken(cookie, cookieName)
      if (!token) throw loginRequired()
      const tokenHash = tokenDigest(token)
      const timestamp = now()

      const context = inWriteTransaction(db, () => {
        const session = sessionByToken.get(tokenHash)
        if (!session) return null
        if (session.status !== 'active' || timestamp >= session.idle_expires_at
            || timestamp >= session.absolute_expires_at) {
          deleteSession.run(tokenHash)
          return null
        }

        const expectedCsrf = csrfFor(token, instanceId)
        if (csrfRequired && !safeEqual(csrfToken, expectedCsrf)) {
          throw new ApiError(403, 'CSRF_FAILED', '请求安全校验失败。')
        }

        const idleExpiresAt = Math.max(
          session.idle_expires_at,
          Math.min(timestamp + IDLE_TIMEOUT_MS, session.absolute_expires_at),
        )
        if (idleExpiresAt !== session.idle_expires_at) updateIdleExpiry.run(idleExpiresAt, tokenHash)
        return {
          user: { id: session.user_id, username: session.username },
          csrfToken: expectedCsrf,
          expiresAt: new Date(idleExpiresAt).toISOString(),
          tokenHash,
        }
      })

      if (!context) throw loginRequired()
      return context
    },

    logout(context) {
      if (typeof context?.tokenHash === 'string') deleteSession.run(context.tokenHash)
      return clearCookie()
    },
  }
}

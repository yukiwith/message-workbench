import { randomUUID } from 'node:crypto'
import { SetupInputError } from './setup.mjs'
import { isSupportedPasswordHash, normalizeUsername } from '../access/password.mjs'
import { inWriteTransaction } from '../storage/sqlite.mjs'

export function normalizeAccountUsername(value) {
  const username = normalizeUsername(value)
  if (!username) throw new SetupInputError('账号名称须为 3 至 64 个字符，且不能包含 NUL。')
  return username
}

export function createLocalAccount(db, { username: suppliedUsername, passwordHash, now = Date.now } = {}) {
  const username = normalizeAccountUsername(suppliedUsername)
  if (!isSupportedPasswordHash(passwordHash)) {
    throw new SetupInputError('无法验证新账号口令。')
  }

  return inWriteTransaction(db, () => {
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
      throw new SetupInputError('本机账号名称已存在。')
    }

    const userId = randomUUID()
    db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(userId, username, passwordHash, now())
    return { userId }
  })
}

export function resetLocalAccountPassword(db, { userId, passwordHash } = {}) {
  if (typeof userId !== 'string' || !userId.trim()) throw new SetupInputError('用户 ID 不能为空。')
  if (!isSupportedPasswordHash(passwordHash)) {
    throw new SetupInputError('无法验证新口令。')
  }

  return inWriteTransaction(db, () => {
    const updated = db.prepare('UPDATE users SET password_hash = ? WHERE id = ?')
      .run(passwordHash, userId)
    if (updated.changes !== 1) throw new SetupInputError('本机账号不存在。')
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId)
    return { userId }
  })
}

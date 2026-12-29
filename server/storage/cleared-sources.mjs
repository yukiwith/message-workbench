import { createHmac } from 'node:crypto'

export function createClearedSources(db) {
  const instance = db.prepare('SELECT cursor_key FROM workbench_instance WHERE singleton = 1').get()
  if (!instance || !/^[0-9a-f]{64}$/u.test(instance.cursor_key)) {
    throw new Error('无法读取来源防重放密钥。')
  }

  const key = Buffer.from(instance.cursor_key, 'hex')
  const findActive = db.prepare(`
    SELECT 1 FROM cleared_sources WHERE source_hash = ? AND expires_at > ?
  `)
  const keepUntil = db.prepare(`
    INSERT INTO cleared_sources (source_hash, expires_at) VALUES (?, ?)
    ON CONFLICT (source_hash) DO UPDATE SET expires_at = MAX(cleared_sources.expires_at, excluded.expires_at)
  `)
  const deleteExpired = db.prepare('DELETE FROM cleared_sources WHERE expires_at <= ?')

  function hash(kind, parts) {
    return createHmac('sha256', key)
      .update(JSON.stringify(['cleared-source/v1', kind, ...parts]))
      .digest('base64url')
  }

  return {
    has(kind, parts, timestamp) {
      return Boolean(findActive.get(hash(kind, parts), timestamp))
    },

    remember(kind, parts, expiresAt) {
      const sourceHash = hash(kind, parts)
      keepUntil.run(sourceHash, expiresAt)
      return sourceHash
    },

    removeExpired(timestamp) {
      return deleteExpired.run(timestamp).changes
    },
  }
}

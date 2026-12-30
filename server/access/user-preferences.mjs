import { isValidAppearance, normalizeAppearance } from '../../shared/appearance.mjs'
import { ApiError, notFound } from './problem.mjs'
import { inWriteTransaction } from '../storage/sqlite.mjs'

export function createUserPreferenceService(db) {
  const read = db.prepare(`
    SELECT p.appearance_json,
      CASE WHEN m.status = 'active' AND u.status = 'active' THEN p.workspace_id END AS workspace_id
    FROM user_preferences p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN memberships m ON m.user_id = p.user_id AND m.workspace_id = p.workspace_id
    WHERE p.user_id = ? AND u.status = 'active'
  `)
  const hasActiveMembership = db.prepare(`
    SELECT 1
    FROM memberships m
    JOIN users u ON u.id = m.user_id
    WHERE m.user_id = ? AND m.workspace_id = ?
      AND m.status = 'active' AND u.status = 'active'
  `)
  const ensureRow = db.prepare('INSERT INTO user_preferences (user_id) VALUES (?) ON CONFLICT (user_id) DO NOTHING')
  const updateAppearance = db.prepare('UPDATE user_preferences SET appearance_json = ? WHERE user_id = ?')
  const updateWorkspace = db.prepare('UPDATE user_preferences SET workspace_id = ? WHERE user_id = ?')

  function view(userId) {
    const row = read.get(userId)
    if (!row) return { appearance: null, workspaceId: null }
    let appearance = null
    if (row.appearance_json !== null) {
      try {
        appearance = normalizeAppearance(JSON.parse(row.appearance_json))
      } catch {
        throw new ApiError(500, 'PREFERENCE_STORAGE_INVALID', '账号外观设置已损坏，无法读取。')
      }
    }
    return { appearance, workspaceId: row.workspace_id ?? null }
  }

  return {
    get(userId) {
      return view(userId)
    },

    patch(userId, input) {
      const hasAppearance = Object.hasOwn(input, 'appearance')
      const hasWorkspace = Object.hasOwn(input, 'workspaceId')
      const importIfMissing = input.importIfMissing === true
      if (!hasAppearance && !hasWorkspace) {
        throw new ApiError(422, 'INVALID_INPUT', '须提供要保存的账号偏好。')
      }
      if (hasAppearance && !isValidAppearance(input.appearance)) {
        throw new ApiError(422, 'INVALID_INPUT', '外观设置格式或参数无效。')
      }
      if (hasWorkspace && (typeof input.workspaceId !== 'string' || !input.workspaceId.trim())) {
        throw new ApiError(422, 'INVALID_INPUT', '须选择有效的当前工作区。')
      }

      return inWriteTransaction(db, () => {
        ensureRow.run(userId)
        const current = read.get(userId)
        if (!current) throw notFound()

        if (hasAppearance && (!importIfMissing || current.appearance_json === null)) {
          updateAppearance.run(JSON.stringify(normalizeAppearance(input.appearance)), userId)
        }

        if (hasWorkspace && (!importIfMissing || current.workspace_id === null)) {
          const workspaceId = input.workspaceId
          if (!hasActiveMembership.get(userId, workspaceId)) throw notFound()
          updateWorkspace.run(workspaceId, userId)
        }

        return view(userId)
      })
    },
  }
}

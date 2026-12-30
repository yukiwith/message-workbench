import { normalizeAppearance, PRESET_ORDER } from '../../shared/appearance.mjs'

export { defaultsFor, normalizeAppearance, PRESETS, PRESET_ORDER } from '../../shared/appearance.mjs'

export const LEGACY_WORKSPACE_PREFERENCE = 'message-workbench.workspace'
const legacyAppearancePrefix = 'message-workbench.appearance.v1.'

export function readLegacyWorkspacePreference() {
  try { return window.localStorage.getItem(LEGACY_WORKSPACE_PREFERENCE) || '' } catch { return '' }
}

export function readLegacyAppearance(userId) {
  if (userId === null || userId === undefined || String(userId).trim() === '') return null
  let stored
  try {
    stored = window.localStorage.getItem(legacyAppearancePrefix + encodeURIComponent(String(userId)))
  } catch {
    return null
  }
  if (!stored) return null
  try {
    const value = JSON.parse(stored)
    if (!value || typeof value !== 'object' || Array.isArray(value) || !PRESET_ORDER.includes(value.preset)) return null
    return normalizeAppearance(value)
  } catch {
    return null
  }
}

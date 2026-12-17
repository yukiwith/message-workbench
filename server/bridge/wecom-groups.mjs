import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateMessageText } from '../core/messages.mjs'
import { isProviderId, readTimestamp } from '../core/validation.mjs'

function validDisplayName(value) {
  return typeof value === 'string' && value.trim() === value && isProviderId(value)
    && [...value].length <= 80 && !/[\u0000-\u001f\u007f]/u.test(value)
}

function readUndatedProbe(probe) {
  if (probe === undefined) return null
  const { startsAt, expiresAt, texts } = probe ?? {}
  if (!Array.isArray(texts) || !texts.length) throw new TypeError('无原发时间的群探测须登记合成文本。')
  const start = readTimestamp(startsAt, 'startsAt')
  const end = readTimestamp(expiresAt, 'expiresAt')
  if (end <= start) throw new TypeError('无原发时间的群探测须设置有效时段。')
  return { startsAt: start, expiresAt: end, texts: new Set(texts.map(validateMessageText)) }
}

export function weComGroupRoutes(groups) {
  // The gateway state contract accepts 50 conversation references, including the private peer.
  if (!Array.isArray(groups) || groups.length > 49) throw new TypeError('企微授权群须为最多 49 项的数组。')
  const routes = new Map()
  for (const group of groups) {
    const { providerConversationId, displayName, verifiedAt, allowedSenderIds, undatedProbe } = group ?? {}
    if (!isProviderId(providerConversationId) || routes.has(providerConversationId) || !validDisplayName(displayName)
        || !Array.isArray(allowedSenderIds) || !allowedSenderIds.length || !allowedSenderIds.every(isProviderId)) {
      throw new TypeError('企微授权群须提供唯一群标识、显示名称和获准发送者。')
    }
    routes.set(providerConversationId, {
      providerConversationId, displayName,
      verifiedAt: new Date(readTimestamp(verifiedAt, 'verifiedAt')).toISOString(),
      allowedSenderIds: new Set(allowedSenderIds), undatedProbe: readUndatedProbe(undatedProbe),
    })
  }
  return routes
}

export function readWeComGroups(dataDir, providerAccountId, privateConversationId) {
  let contents
  try {
    contents = readFileSync(join(dataDir, 'config', 'wecom-groups.json'), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { groups: [] }
    throw error
  }

  try {
    const { providerAccountId: configuredAccount, botDisplayName, groups } = JSON.parse(contents.replace(/^\uFEFF/u, ''))
    if (configuredAccount === providerAccountId && validDisplayName(botDisplayName)) {
      const routes = weComGroupRoutes(groups)
      if (routes.has(privateConversationId)) throw new TypeError('企微群标识与本人单聊重复。')
      return { botDisplayName, groups }
    }
  } catch {
    throw new Error('本机企微授权群配置无效，请检查 config/wecom-groups.json。')
  }
  throw new Error('本机企微授权群配置与已绑定的机器人不一致。')
}

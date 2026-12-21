import { setTimeout as delay } from 'node:timers/promises'

const maxAttempts = 3

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasNoWarnings(status) {
  if (Object.hasOwn(status, 'partial') && typeof status.partial !== 'boolean') return false
  if (status.partial === true) return false
  return !Object.hasOwn(status, 'warnings')
    || (Array.isArray(status.warnings) && status.warnings.length === 0)
}

async function providerOwnership(status, { wechatAccountId, checkWeChat, checkWeCom, verifyWeComPaused, allowMissingWeChat }) {
  if (!isRecord(status) || !isRecord(status.channelAccounts)) return 'unavailable'
  if (!checkWeChat && !checkWeCom) return 'unavailable'

  const { channelAccounts } = status
  let personalAccounts = []
  let personalRows = []
  let rawWeChatAccounts
  if (checkWeChat) {
    if (typeof wechatAccountId !== 'string' || !wechatAccountId) return 'unavailable'
    rawWeChatAccounts = channelAccounts['openclaw-weixin']
    personalRows = Array.isArray(rawWeChatAccounts) ? rawWeChatAccounts : []
    personalAccounts = personalRows.filter(account => account?.accountId === wechatAccountId)
    if (personalAccounts.some(account => isRecord(account) && account.running === true)) return 'conflict'
  }

  let companyAccounts = []
  if (checkWeCom) {
    const hasWeComRows = Object.hasOwn(channelAccounts, 'wecom') && channelAccounts.wecom !== undefined
    const rawWeComAccounts = channelAccounts.wecom
    if (hasWeComRows && !Array.isArray(rawWeComAccounts)) return 'unavailable'
    companyAccounts = Array.isArray(rawWeComAccounts) ? rawWeComAccounts : []
    if (companyAccounts.some(account => isRecord(account) && account.running === true)) return 'conflict'
    if (!companyAccounts.every(account => isRecord(account) && typeof account.running === 'boolean')) {
      return 'unavailable'
    }
  }

  if (checkWeChat) {
    const wellFormed = personalRows.every(account => isRecord(account)
      && typeof account.accountId === 'string' && typeof account.running === 'boolean')
    if (!wellFormed || (rawWeChatAccounts !== undefined && !Array.isArray(rawWeChatAccounts))) return 'unavailable'
    const stopped = personalAccounts.length === 1 && personalAccounts[0].running === false
    const noRegisteredAccount = allowMissingWeChat && personalAccounts.length === 0 && hasNoWarnings(status)
    if (!stopped && !noRegisteredAccount) return 'unavailable'
  }

  if (!checkWeCom) return 'exclusive'
  if (companyAccounts.length > 0) return 'exclusive'
  if (!hasNoWarnings(status)) return 'unavailable'
  if (typeof verifyWeComPaused !== 'function') return 'unavailable'
  if (await verifyWeComPaused() !== true) return 'unavailable'
  return 'exclusive'
}

export async function checkProviderOwnership({
  readStatus,
  wechatAccountId,
  signal,
  record,
  checkWeChat = true,
  checkWeCom = () => true,
  verifyWeComPaused,
  allowMissingWeChat = false,
  retryDelayMs = 5_000,
}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted()
    let ownership = 'unavailable'
    let reason = 'incomplete_status'
    try {
      ownership = await providerOwnership(await readStatus(), {
        wechatAccountId, checkWeChat: checkWeChat !== false, checkWeCom: checkWeCom() === true,
        verifyWeComPaused, allowMissingWeChat,
      })
    } catch (error) {
      if (error?.killed === true && error.signal) reason = 'command_timeout'
      else if (error instanceof SyntaxError) reason = 'invalid_json'
      else reason = 'command_failed'
    }
    signal.throwIfAborted()
    if (ownership !== 'unavailable') {
      if (attempt > 1 && ownership === 'exclusive') record({ action: 'provider_ownership_verified', attempt })
      return ownership
    }
    record({ action: 'provider_ownership_check_failed', attempt, reason })
    if (attempt < maxAttempts) await delay(retryDelayMs, undefined, { signal })
  }
  return 'unavailable'
}

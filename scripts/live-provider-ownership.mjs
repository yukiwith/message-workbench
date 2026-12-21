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

async function providerOwnership(status, wechatAccountId, checkWeCom, verifyWeComPaused) {
  if (!isRecord(status) || !isRecord(status.channelAccounts)) return 'unavailable'
  const { channelAccounts } = status
  const shouldCheckWeCom = checkWeCom === true
  const rawWeChatAccounts = channelAccounts['openclaw-weixin']
  const personalRows = Array.isArray(rawWeChatAccounts) ? rawWeChatAccounts : []
  const personalAccounts = personalRows.filter(account => account?.accountId === wechatAccountId)
  const selectedPersonalRunning = personalAccounts.some(account => isRecord(account) && account.running === true)
  if (selectedPersonalRunning) return 'conflict'

  if (!shouldCheckWeCom) {
    if (!Array.isArray(rawWeChatAccounts)
        || !personalRows.every(account => isRecord(account)
          && typeof account.accountId === 'string' && typeof account.running === 'boolean')) return 'unavailable'
    return personalAccounts.length === 1 && personalAccounts[0].running === false ? 'exclusive' : 'unavailable'
  }

  const hasWeComRows = Object.hasOwn(channelAccounts, 'wecom') && channelAccounts.wecom !== undefined
  const rawWeComAccounts = channelAccounts.wecom
  const companyAccounts = Array.isArray(rawWeComAccounts) ? rawWeComAccounts : []
  const selectedWeComRunning = companyAccounts.some(account => isRecord(account) && account.running === true)
  if (selectedWeComRunning) return 'conflict'

  if (!Array.isArray(rawWeChatAccounts)
      || (hasWeComRows && !Array.isArray(rawWeComAccounts))
      || !personalRows.every(account => isRecord(account)
        && typeof account.accountId === 'string' && typeof account.running === 'boolean')
      || !companyAccounts.every(account => isRecord(account) && typeof account.running === 'boolean')) {
    return 'unavailable'
  }

  if (personalAccounts.length !== 1 || personalAccounts[0].running !== false) {
    return 'unavailable'
  }

  if (companyAccounts.length > 0) {
    return companyAccounts.every(account => account.running === false) ? 'exclusive' : 'unavailable'
  }
  if (!hasNoWarnings(status)) return 'unavailable'
  if (typeof verifyWeComPaused !== 'function') return 'unavailable'
  return await verifyWeComPaused() === true ? 'exclusive' : 'unavailable'
}

export async function checkProviderOwnership({
  readStatus,
  wechatAccountId,
  signal,
  record,
  checkWeCom = () => true,
  verifyWeComPaused,
  retryDelayMs = 5_000,
}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted()
    let ownership = 'unavailable'
    let reason = 'incomplete_status'
    try {
      ownership = await providerOwnership(await readStatus(), wechatAccountId, checkWeCom(), verifyWeComPaused)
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

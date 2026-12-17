import { setTimeout as delay } from 'node:timers/promises'

const maxAttempts = 3

function providerOwnership(status, wechatAccountId) {
  const wecom = status?.channelAccounts?.wecom
  const wechat = status?.channelAccounts?.['openclaw-weixin']
  const companyAccounts = Array.isArray(wecom) ? wecom : []
  const personalAccounts = Array.isArray(wechat)
    ? wechat.filter(account => account?.accountId === wechatAccountId) : []
  if (companyAccounts.some(account => account?.running === true)
      || personalAccounts.some(account => account.running === true)) return 'conflict'
  if (companyAccounts.length && companyAccounts.every(account => account?.running === false)
      && personalAccounts.length === 1 && personalAccounts[0].running === false) return 'exclusive'
  return 'unavailable'
}

export async function checkProviderOwnership({ readStatus, wechatAccountId, signal, record, retryDelayMs = 5_000 }) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted()
    let ownership = 'unavailable'
    let reason = 'incomplete_status'
    try {
      ownership = providerOwnership(await readStatus(), wechatAccountId)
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

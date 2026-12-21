import { createLiveDirectBridge } from '../server/bridge/live-direct.mjs'
import { startWeChatTransport, WECHAT_PLUGIN_VERSION } from '../server/bridge/wechat-transport.mjs'
import { clearWeChatAccount, isWeChatAccountRegistered, readWeChatRuntime } from './live-wechat-account.mjs'

const ownershipIntervalMs = 30_000
const retryIntervalMs = 10_000

export function createLiveWeChatRuntime({
  clawDir, credentialsDirectory, gatewayVersion, clientFor, getPluginVersion, checkOwnership, signal,
  record, fetchImpl, now = Date.now,
}) {
  let runtime = null
  let expiredCredential = null
  let retryTarget = null
  let retryAt = 0

  const log = (action, details = {}) => record({ channel: 'wechat', action, ...details })
  const statePath = target => `/bridge/v1/connections/${target.id}/state`
  function reportState(client, target, observedState) {
    return client.request('PUT', statePath(target), {
      authorizationVersion: target.authorizationVersion,
      providerAccountId: target.accountId,
      gatewayVersion,
      pluginVersion: WECHAT_PLUGIN_VERSION,
      observedState,
      capabilities: {},
    })
  }

  async function stop() {
    if (!runtime) return
    await runtime.transport.stop()
    await runtime.bridge.stop()
    runtime = null
  }

  async function recoverRevocation(target) {
    const client = clientFor(target)
    const { data } = await client.request('GET', statePath(target))
    if (data.status !== 'revoking' || data.authorizationVersion !== target.authorizationVersion) return

    // Following an interrupted cleanup, OpenClaw may omit the unregistered account entirely.
    const registered = isWeChatAccountRegistered(clawDir, target.accountId)
    const ownership = await checkOwnership(target.accountId, !registered)
    if (ownership !== 'exclusive') {
      log('gateway_revocation_pending', { ownership })
      return
    }
    signal.throwIfAborted()
    const cleanup = clearWeChatAccount(clawDir, target.accountId, { revokedAt: target.revokeStartedAt, credentialsDirectory })
    if (!cleanup.cleared) {
      log('gateway_revocation_pending', { reason: cleanup.reason })
      return
    }

    const confirmed = await reportState(client, target, 'revocation_confirmed')
    if (confirmed.data.status !== 'revoked') throw new Error('工作台尚未确认撤回。')
    log('gateway_revocation_confirmed', { httpStatus: confirmed.status })
  }

  async function start(target) {
    const client = clientFor(target)
    // A new poller has no authenticated subscription from the previous process.
    if (target.status === 'enabled') await reportState(client, target, 'offline')

    const source = readWeChatRuntime(clawDir, target)
    const { accountId, account, cursorPath, verifiedAt, credentialUpdatedAt } = source
    if ((target.status === 'expired' && credentialUpdatedAt <= target.updatedAt)
        || (expiredCredential?.accountId === accountId && credentialUpdatedAt <= expiredCredential.updatedAt)) return
    if (getPluginVersion() !== WECHAT_PLUGIN_VERSION) {
      log('plugin_version_unsupported', { expectedVersion: WECHAT_PLUGIN_VERSION })
      return
    }
    const ownership = await checkOwnership(accountId)
    if (ownership !== 'exclusive') {
      log(ownership === 'conflict' ? 'provider_ownership_conflict' : 'provider_ownership_unavailable')
      return
    }
    signal.throwIfAborted()

    const bridge = createLiveDirectBridge({
      client, connectionId: target.id, channel: 'wechat', providerAccountId: accountId, senderId: account.userId,
      gatewayVersion, pluginVersion: WECHAT_PLUGIN_VERSION, verifiedAt, record, now,
    })
    try {
      const transport = startWeChatTransport({
        ...bridge, signal, fetchImpl, accountId, cursorPath, baseUrl: account.baseUrl, token: account.token,
        allowedSenderId: account.userId,
        async onOffline(error) {
          if (error?.code === 'WECHAT_TOKEN_STALE') expiredCredential = { accountId, updatedAt: credentialUpdatedAt }
          await bridge.onOffline(error)
        },
        onError(error) {
          const code = /^WECHAT_[A-Z_]+$/u.test(error?.code) ? error.code : undefined
          log('transport_error', { code })
        },
      })
      const active = { targetId: target.id, accountId, credentialUpdatedAt, bridge, transport, checkedAt: now(), done: false }
      runtime = active
      void transport.done.finally(() => { active.done = true }).catch(() => {})
      log('transport_started')
    } catch (error) {
      await bridge.stop()
      throw error
    }
  }

  return {
    stop,
    async reconcile(target) {
      if (signal.aborted) return
      const inactive = !target || ['revoking', 'revoked'].includes(target.status)
      if (runtime && (inactive || runtime.done || runtime.targetId !== target.id
          || (target.accountId && target.accountId !== runtime.accountId))) await stop()
      if (!target || target.status === 'revoked') return

      if (runtime) {
        if (now() - runtime.checkedAt < ownershipIntervalMs) return
        try {
          const { accountId, credentialUpdatedAt } = readWeChatRuntime(clawDir, target)
          const ownership = await checkOwnership(runtime.accountId)
          if (ownership === 'exclusive' && accountId === runtime.accountId
              && credentialUpdatedAt === runtime.credentialUpdatedAt) {
            runtime.checkedAt = now()
            return
          }
          log(ownership === 'conflict' ? 'provider_ownership_changed' : 'provider_account_unavailable')
        } catch {
          log('provider_account_unavailable')
        }
        await stop()
        return
      }

      const attemptTarget = `${target.id}/${target.status}`
      if (attemptTarget === retryTarget && now() < retryAt) return
      retryTarget = attemptTarget
      retryAt = now() + retryIntervalMs
      try {
        if (target.status === 'revoking') await recoverRevocation(target)
        else await start(target)
      } catch (error) {
        if (signal.aborted) return
        const code = /^WECHAT_[A-Z_]+$/u.test(error?.code) ? error.code : undefined
        log(target.status === 'revoking' ? 'gateway_revocation_pending' : 'runtime_unavailable',
          { code, httpStatus: error?.status ?? 0 })
      }
    },
  }
}

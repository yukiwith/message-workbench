import { isProviderId } from '../server/core/validation.mjs'

const bindingPath = connectionId => `/bridge/v1/connections/${connectionId}/wecom-binding`
const bridgeTargetId = /^[A-Za-z0-9_-]{1,64}$/u
const enrollmentPhases = new Set([
  'awaiting_bridge', 'awaiting_credentials', 'provider_conflict', 'connecting',
  'awaiting_challenge', 'ready',
])

export function selectWeComRuntimeMode(target, binding) {
  if (!target || ['revoking', 'revoked'].includes(target.status)) return null
  if (!binding && target.hasEnrollment) return null
  if (enrollmentPhases.has(binding?.phase)) {
    return ['binding_pending', 'disabled'].includes(target.status) ? 'challenge' : null
  }
  if (binding?.phase === 'authorized' || !binding) {
    return ['enabled', 'disabled'].includes(target.status) ? 'authorized' : null
  }
  return null
}

export function createChallengeProofHandler({ client, connectionId, providerAccountId, isCurrent = () => true, now = Date.now,
  onError = () => {} } = {}) {
  if (!client || typeof client.request !== 'function' || typeof connectionId !== 'string'
      || !bridgeTargetId.test(connectionId) || !isProviderId(providerAccountId)
      || typeof isCurrent !== 'function' || typeof now !== 'function' || typeof onError !== 'function') {
    throw new TypeError('企微核验码处理器依赖项无效。')
  }

  return async function handleChallengeMessage(message) {
    if (!isCurrent() || message?.conversationType !== 'direct'
        || !isProviderId(message.providerSenderId)
        || message.providerConversationId !== message.providerSenderId
        || !isProviderId(message.providerMessageId)
        || typeof message.text !== 'string' || !/^WB-[A-Za-z0-9_-]{10,16}$/u.test(message.text)
        || !Number.isSafeInteger(message.receivedAt)) return false

    try {
      const { data: binding } = await client.request('GET', bindingPath(connectionId))
      if (!isCurrent() || binding?.phase !== 'awaiting_challenge'
          || !Number.isSafeInteger(binding.authorizationVersion) || binding.authorizationVersion < 1) return false

      const challenge = binding.challenge
      const expiresAt = typeof challenge?.expiresAt === 'string' ? Date.parse(challenge.expiresAt) : NaN
      if (typeof challenge?.code !== 'string' || !/^WB-[A-Za-z0-9_-]{10,16}$/u.test(challenge.code)
          || !Number.isSafeInteger(expiresAt) || message.receivedAt >= expiresAt || now() >= expiresAt
          || message.text !== challenge.code) return false

      await client.request('POST', `${bindingPath(connectionId)}/proof`, {
        authorizationVersion: binding.authorizationVersion,
        providerAccountId,
        providerSenderId: message.providerSenderId,
        providerConversationId: message.providerConversationId,
        providerMessageId: message.providerMessageId,
        challengeCode: challenge.code,
      })
      return true
    } catch (error) {
      onError(error)
      return false
    }
  }
}

export function createWeComModeController({ startChallenge, startAuthorized, onError = () => {} } = {}) {
  if (typeof startChallenge !== 'function' || typeof startAuthorized !== 'function'
      || typeof onError !== 'function') throw new TypeError('企微运行模式控制器依赖项无效。')

  let current = null
  let queue = Promise.resolve()

  async function closeCurrent() {
    if (!current) return true
    const runtime = current
    try {
      const closed = await runtime.handle.stop()
      if (closed === false) return false
      if (current === runtime) current = null
      return true
    } catch (error) {
      onError(error, { targetId: runtime.targetId, mode: runtime.mode, stage: 'stop' })
      return false
    }
  }

  async function select({ targetId, mode, identity, context } = {}) {
    if (mode !== null && mode !== 'challenge' && mode !== 'authorized') {
      throw new TypeError('企微运行模式无效。')
    }
    if (mode !== null && (typeof targetId !== 'string' || !bridgeTargetId.test(targetId))) {
      throw new TypeError('企微连接标识无效。')
    }

    if (mode === null) {
      if (!current) return true
      if (targetId !== undefined && current.targetId !== targetId) return false
      return closeCurrent()
    }

    if (current && current.targetId === targetId && current.mode === mode && current.identity === identity) {
      return current.handle
    }
    if (!await closeCurrent()) return null

    try {
      const start = mode === 'challenge' ? startChallenge : startAuthorized
      const handle = await start(context)
      if (!handle || typeof handle.stop !== 'function') throw new TypeError('企微传输未提供关闭方法。')
      current = { targetId, mode, identity, handle }
      return handle
    } catch (error) {
      onError(error, { targetId, mode, stage: 'start' })
      return null
    }
  }

  function isCurrent(targetId, mode, identity) {
    return Boolean(current && current.targetId === targetId && current.mode === mode
      && (identity === undefined || current.identity === identity))
  }

  function reconcile(options) {
    const next = queue.then(() => select(options))
    queue = next.catch(() => {})
    return next
  }

  return {
    reconcile,
    isCurrent,
    async stop() {
      const stopped = await reconcile({ mode: null })
      await queue
      return current === null && stopped === true
    },
    get current() {
      if (!current) return null
      const { targetId, mode, identity, handle } = current
      return { targetId, mode, identity,
        ...(handle.providerAccountId ? { providerAccountId: handle.providerAccountId } : {}) }
    },
  }
}

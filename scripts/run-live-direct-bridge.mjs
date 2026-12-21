import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { loadBridgeKeys } from '../server/bridge/auth.mjs'
import { createBridgeClient } from '../server/bridge/client.mjs'
import { createLiveDirectBridge } from '../server/bridge/live-direct.mjs'
import { readWeComGroups } from '../server/bridge/wecom-groups.mjs'
import { resolveBridgeConnectionIds } from '../server/bridge/wecom-scope.mjs'
import { startWeComTransport } from '../server/bridge/wecom-transport.mjs'
import { startWeChatTransport } from '../server/bridge/wechat-transport.mjs'
import { createChallengeProofHandler, createWeComModeController, selectWeComRuntimeMode } from './live-wecom-binding.mjs'
import { isProviderId } from '../server/core/validation.mjs'
import { localConfig, openDataDirectory } from '../server/local/directory.mjs'
import { createLocalWeComPauseVerifier } from '../server/local/wecom-config.mjs'
import { checkProviderOwnership } from './live-provider-ownership.mjs'
import { clearWeComBotCredentials } from './wecom-revocation.mjs'

const run = promisify(execFile)
const readJson = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, ''))
const log = data => console.log(JSON.stringify({ at: new Date().toISOString(), ...data }))
const revokedStates = new Set(['revoking', 'revoked'])

function installedPlugin(projects, prefix, packageName) {
  const candidates = readdirSync(projects, { withFileTypes: true })
    .filter(item => item.isDirectory() && item.name.startsWith(prefix))
  if (candidates.length !== 1) throw new Error(`无法唯一定位已安装的 ${packageName}。`)
  const manifestPath = join(projects, candidates[0].name, 'node_modules', packageName, 'package.json')
  const { name, version } = readJson(manifestPath)
  if (name !== packageName || typeof version !== 'string') throw new Error('已安装的渠道插件信息无效。')
  return { version, require: createRequire(manifestPath) }
}

function readTargets(dataDir, keys, weComOnly) {
  const db = new DatabaseSync(join(dataDir, 'workbench.sqlite'), { readOnly: true })
  try {
    const lookup = db.prepare(`SELECT c.channel, c.provider_account_id AS accountId,
      c.status, c.workspace_id AS workspaceId, c.authorization_version AS authorizationVersion,
      c.gateway_plugin_version AS gatewayPluginVersion
      FROM connections c WHERE c.id = ?`)
    const hasWeComBinding = db.prepare('SELECT 1 FROM wecom_bindings WHERE connection_id = ?')
    const targets = new Map()
    let wecomError = null
    for (const [keyId, { secret, connectionIds }] of keys) {
      let anchor
      try {
        if (connectionIds.size !== 1) throw new Error('实测桥接的每把密钥须限定一条连接。')
        const [anchorId] = connectionIds
        anchor = lookup.get(anchorId)
        if (weComOnly && anchor?.channel === 'wechat') continue
        const resolvedIds = resolveBridgeConnectionIds(db, connectionIds)
        if (!anchor || !(resolvedIds instanceof Set) || resolvedIds.size !== 1) {
          throw new Error('实测桥接的连接锚点未解析为唯一目标。')
        }
        const [id] = resolvedIds
        const connection = lookup.get(id)
        const weComRevocation = connection?.channel === 'wecom' && revokedStates.has(connection.status)
        if (!connection || connection.channel !== anchor.channel || connection.workspaceId !== anchor.workspaceId
            || !['wecom', 'wechat'].includes(connection.channel) || targets.has(connection.channel)
            || (!weComRevocation && !['binding_pending', 'disabled', 'enabled'].includes(connection.status))) {
          throw new Error('实测桥接需要两路各自唯一的本机连接及可识别的状态。')
        }
        targets.set(connection.channel, {
          ...connection, id, keyId, secret,
          hasEnrollment: connection.channel === 'wecom' && Boolean(hasWeComBinding.get(id)),
        })
      } catch (error) {
        if (anchor?.channel !== 'wecom') throw error
        wecomError = error
      }
    }
    let wecom = targets.get('wecom')
    const wechat = targets.get('wechat')
    if (!weComOnly && !wechat) throw new Error('实测桥接需要个人微信本机连接。')
    if (wecom && wechat && wecom.workspaceId !== wechat.workspaceId) {
      wecomError = new Error('企微与个人微信须位于同一工作区。')
      wecom = null
    }
    if (!wecom && !wecomError) wecomError = new Error('未解析到企微连接目标。')
    let direct = []
    if (wecom && !['revoked', 'revoking'].includes(wecom.status) && wecom.accountId) {
      try {
        direct = db.prepare(`SELECT s.provider_sender_id AS senderId,
            min(s.verified_at, a.verified_at) AS verifiedAt
          FROM sender_mappings s JOIN conversation_access a
            ON a.connection_id = s.connection_id AND a.provider_conversation_id = s.provider_sender_id
          WHERE s.connection_id = ? AND a.type = 'direct'`).all(wecom.id)
        if (direct.length > 1) throw new Error('企微须仅绑定一个已核验的本人私聊。')
      } catch (error) {
        wecomError = error
        wecom = null
        direct = []
      }
    }
    const peer = direct[0]
    return { wecom: wecom ? { ...wecom, ...(peer ? { ...peer, verifiedAt: new Date(peer.verifiedAt).toISOString() } : {}) } : null,
      wechat, wecomError }
  } finally {
    db.close()
  }
}

function readWeComCredentials(configPath) {
  let config
  try {
    const file = lstatSync(configPath)
    if (!file.isFile() || file.isSymbolicLink()) return null
    config = readJson(configPath)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  const company = config.channels?.wecom
  if (!company || typeof company !== 'object' || Array.isArray(company) || company.accounts
      || (company.connectionMode && company.connectionMode !== 'websocket')
      || !isProviderId(company.botId) || typeof company.secret !== 'string' || !company.secret.trim()) return null
  const fingerprint = createHash('sha256').update(JSON.stringify([company.botId, company.secret])).digest('hex')
  return { botId: company.botId, secret: company.secret, fingerprint }
}

function readWeComPeer(dataDir, connectionId) {
  const db = new DatabaseSync(join(dataDir, 'workbench.sqlite'), { readOnly: true })
  try {
    const peers = db.prepare(`SELECT s.provider_sender_id AS senderId,
        min(s.verified_at, a.verified_at) AS verifiedAt
      FROM sender_mappings s JOIN conversation_access a
        ON a.connection_id = s.connection_id AND a.provider_conversation_id = s.provider_sender_id
      WHERE s.connection_id = ? AND a.type = 'direct'`).all(connectionId)
    if (peers.length !== 1) return null
    return { ...peers[0], verifiedAt: new Date(peers[0].verifiedAt).toISOString() }
  } finally {
    db.close()
  }
}

function verifiedWeChatPeer(personalDir, accountId, userId) {
  const contextPath = join(personalDir, 'accounts', `${accountId}.context-tokens.json`)
  try {
    const contexts = readJson(contextPath)
    return typeof contexts?.[userId] === 'string' && contexts[userId]
      ? statSync(contextPath).mtime.toISOString() : null
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function readWeChatRuntime(clawDir, wechat) {
  const personalDir = join(clawDir, 'openclaw-weixin')
  const accounts = readJson(join(personalDir, 'accounts.json'))
  if (!Array.isArray(accounts) || accounts.length !== 1 || typeof accounts[0] !== 'string'
      || !/^[A-Za-z0-9_-]+$/u.test(accounts[0])) throw new Error('当前需要唯一且已扫码的个人微信测试账号。')
  const [accountId] = accounts
  const account = readJson(join(personalDir, 'accounts', `${accountId}.json`))
  const personalOrigin = URL.parse(account.baseUrl)
  if (!isProviderId(account.userId) || typeof account.token !== 'string' || !account.token
      || personalOrigin?.origin !== 'https://ilinkai.weixin.qq.com'
      || (wechat.accountId !== null && wechat.accountId !== accountId)) throw new Error('个人微信账号或绑定本人标识无效。')
  return { accountId, account, personalDir, verifiedAt: verifiedWeChatPeer(personalDir, accountId, account.userId) }
}

async function main() {
  if (process.platform !== 'win32' || !process.env.APPDATA) throw new Error('实测入口需要 Windows 上已配置的 OpenClaw。')
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('实时桥接需要正常的 TLS 证书验证。')

  const weComOnly = process.argv.includes('--wecom-only')
  const { port, dataDir } = localConfig()
  const bridgeKeys = loadBridgeKeys(dataDir)
  const initialTargets = readTargets(dataDir, bridgeKeys, weComOnly)
  let { wecom, wecomError } = initialTargets
  const sourceTimeAllowed = process.env.WB_WECOM_ALLOW_LIVE_WITHOUT_SOURCE_TIME === '1'
  const clawDir = process.env.OPENCLAW_STATE_DIR || join(homedir(), '.openclaw')
  const configPath = process.env.OPENCLAW_CONFIG_PATH || join(clawDir, 'openclaw.json')
  if (!isAbsolute(clawDir) || !isAbsolute(configPath)) throw new Error('OpenClaw 的运行路径须为本机绝对路径。')
  const verifyLocalWeComPaused = createLocalWeComPauseVerifier()
  const personal = weComOnly ? null : readWeChatRuntime(clawDir, initialTargets.wechat)

  const clawCli = join(process.env.APPDATA, 'npm', 'node_modules', 'openclaw', 'openclaw.mjs')
  const childOptions = { windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 }
  const { stdout: versionText } = await run(process.execPath, [clawCli, '--version'], childOptions)
  const gatewayVersion = versionText.trim()

  const projects = join(clawDir, 'npm', 'projects')
  const origin = `http://127.0.0.1:${port}`
  const localBridges = []
  const transports = new Set()
  const controller = new AbortController()
  const { signal } = controller
  const stop = () => controller.abort()
  const stopSignals = ['SIGINT', 'SIGTERM', 'SIGBREAK']
  for (const event of stopSignals) process.on(event, stop)

  async function callGateway(method, params) {
    const args = [clawCli, 'gateway', 'call', method, '--timeout', '10000', '--json']
    if (params !== undefined) args.push('--params', JSON.stringify(params))
    const { stdout } = await run(process.execPath, args, { ...childOptions, timeout: 15_000, signal })
    return JSON.parse(stdout)
  }

  function checkOwnership(checkWeCom, botId) {
    return checkProviderOwnership({ readStatus: () => callGateway('channels.status'),
      checkWeCom: () => checkWeCom, checkWeChat: !weComOnly, wechatAccountId: personal?.accountId, signal, record: log,
      verifyWeComPaused: botId && verifyLocalWeComPaused ? () => verifyLocalWeComPaused({ botId }) : undefined })
  }

  let release
  let companyPlugin
  let lastBindingReport = new Map()
  let lastRevocationAttempt = new Map()
  let ownershipCheckedAt = 0
  let ownershipTargetId = null
  let ownershipFingerprint = null
  let ownershipResult = 'unavailable'
  const credentialRetryAt = new Map()
  let bindingRuntime = null
  let lastSourceTimeGateTarget = null
  let lastWeComTargetError = null

  const wecomModes = createWeComModeController({
    startChallenge: startChallengeTransport,
    startAuthorized: startAuthorizedTransport,
    onError(error, context) {
      log({ channel: 'wecom', action: 'runtime_transition_failed',
        stage: context?.stage, httpStatus: error?.status ?? 0 })
    },
  })

  function bridgeFor(connection, source) {
    const client = createBridgeClient({ origin, keyId: connection.keyId, secret: connection.secret })
    const bridge = createLiveDirectBridge({ client, connectionId: connection.id, channel: connection.channel,
      gatewayVersion, record: log, ...source })
    localBridges.push(bridge)
    return bridge
  }

  function clientFor(connection) {
    return createBridgeClient({ origin, keyId: connection.keyId, secret: connection.secret })
  }

  function bindingPath(connectionId) {
    return `/bridge/v1/connections/${connectionId}/wecom-binding`
  }

  function statePath(connectionId) {
    return `/bridge/v1/connections/${connectionId}/state`
  }

  async function getBinding(client, target) {
    try {
      const { data } = await client.request('GET', bindingPath(target.id))
      return data
    } catch (error) {
      if (error.status === 404) return null
      throw error
    }
  }

  async function reportBinding(target, binding, state, providerAccountId, pluginVersion, force = false) {
    if (!Number.isSafeInteger(binding?.authorizationVersion) || binding.authorizationVersion < 1) return false
    const client = clientFor(target)
    const key = `${target.id}/${binding.authorizationVersion}/${state}/${providerAccountId || ''}`
    if (!force && lastBindingReport.get(target.id) === key) return true
    const body = {
      authorizationVersion: binding.authorizationVersion,
      state,
      ...(providerAccountId ? { providerAccountId } : {}),
    }
    if (state === 'online') {
      body.gatewayVersion = gatewayVersion
      body.pluginVersion = pluginVersion
      body.capabilities = {
        intake: 'available', query: 'available', reply: 'available',
        group: 'unavailable', media: 'unavailable', proactive: 'unavailable',
      }
    }
    try {
      const { data } = await client.request('PUT', bindingPath(target.id), body)
      lastBindingReport.set(target.id, key)
      return data
    } catch (error) {
      log({ channel: 'wecom', action: 'binding_state_report_failed', state, httpStatus: error.status ?? 0 })
      return false
    }
  }

  function currentCompanySdk() {
    companyPlugin ??= installedPlugin(projects, 'wecom-wecom-openclaw-plugin-', '@wecom/wecom-openclaw-plugin')
    const { WSClient } = companyPlugin.require('@wecom/aibot-node-sdk')
    if (typeof WSClient !== 'function') throw new Error('已安装的企微 SDK 缺少 WebSocket 客户端。')
    return { pluginVersion: companyPlugin.version, WSClient }
  }

  function readCredentialsSafely() {
    try {
      return readWeComCredentials(configPath)
    } catch {
      return null
    }
  }

  async function ensureWeComOwnership(target, { botId, fingerprint }, force = false) {
    const current = Date.now()
    if (!force && target.id === ownershipTargetId && fingerprint === ownershipFingerprint
        && current - ownershipCheckedAt < 2_000) return ownershipResult
    ownershipTargetId = target.id
    ownershipFingerprint = fingerprint
    ownershipCheckedAt = current
    ownershipResult = await checkOwnership(true, botId)
    return ownershipResult
  }

  function markCredentialRetry(targetId, fingerprint) {
    credentialRetryAt.set(targetId, { fingerprint, retryAt: Date.now() + 5_000 })
  }

  function canRetryCredentials(targetId, fingerprint) {
    const retry = credentialRetryAt.get(targetId)
    if (!retry || retry.fingerprint !== fingerprint || Date.now() >= retry.retryAt) return true
    return false
  }

  async function stopWeComMode(targetId) {
    const closed = await wecomModes.reconcile({ targetId, mode: null })
    if (closed && bindingRuntime?.targetId === targetId) bindingRuntime = null
    return closed
  }

  async function startChallengeTransport(context) {
    const { target, binding, credentials, pluginVersion, WSClient, client, identity } = context
    const runtime = { targetId: target.id, authorizationVersion: binding.authorizationVersion,
      providerAccountId: credentials.botId, fingerprint: credentials.fingerprint, pluginVersion,
      client, online: false, lastHeartbeatAt: 0, failed: false }
    const handleMessage = createChallengeProofHandler({
      client,
      connectionId: target.id,
      providerAccountId: credentials.botId,
      isCurrent: () => wecomModes.isCurrent(target.id, 'challenge', identity),
      onError: error => log({ channel: 'wecom', action: 'challenge_proof_failed', httpStatus: error.status ?? 0 }),
    })
    let transport
    const onAuthenticationFailure = error => {
      if (runtime.failed) return
      runtime.failed = true
      markCredentialRetry(target.id, credentials.fingerprint)
      log({ channel: 'wecom', action: 'transport_error', httpStatus: error?.status ?? 0 })
      queueMicrotask(() => {
        void (async () => {
          await stopWeComMode(target.id)
          await reportBinding(target, binding, 'awaiting_credentials', credentials.botId, pluginVersion)
        })()
      })
    }
    try {
      transport = startWeComTransport({
        WSClient, botId: credentials.botId, secret: credentials.secret, groups: [],
        onConnected: () => log({ channel: 'wecom', action: 'challenge_transport_connected' }),
        onOnline: async () => {
          runtime.online = true
          credentialRetryAt.delete(target.id)
          const reported = await reportBinding(target, binding, 'online', credentials.botId, pluginVersion, true)
          if (reported) runtime.lastHeartbeatAt = Date.now()
        },
        onOffline: async () => {
          runtime.online = false
          await reportBinding(target, binding, 'offline', credentials.botId, pluginVersion)
        },
        onMessage: handleMessage,
        onError: onAuthenticationFailure,
      })
    } catch (error) {
      onAuthenticationFailure(error)
      throw error
    }
    transports.add(transport)
    runtime.transport = transport
    bindingRuntime = runtime
    return {
      providerAccountId: credentials.botId,
      stop() {
        const closed = transport.stop()
        if (closed) {
          transports.delete(transport)
          if (bindingRuntime === runtime) bindingRuntime = null
        }
        return closed
      },
    }
  }

  async function startAuthorizedTransport(context) {
    const { target, credentials, pluginVersion, WSClient, groups, botDisplayName, identity } = context
    const peer = readWeComPeer(dataDir, target.id)
    if (!peer) throw new Error('企微连接缺少唯一的已核验本人私聊。')
    const runtime = { targetId: target.id, authorizationVersion: target.authorizationVersion,
      providerAccountId: target.accountId, fingerprint: credentials.fingerprint, pluginVersion,
      online: false, lastHeartbeatAt: 0, failed: false }
    let transport
    let bridge
    bridge = bridgeFor(target, {
      providerAccountId: target.accountId,
      senderId: peer.senderId,
      pluginVersion,
      verifiedAt: peer.verifiedAt,
      acceptUndatedLiveWeCom: true,
      groups,
      async revokeProvider({ clearCredentials }) {
        if (transport) {
          if (!transport.stop()) throw new Error('企微长连接尚未确认关闭。')
          transports.delete(transport)
          transport = null
        }
        if (clearCredentials) {
          await clearWeComBotCredentials({ configPath, botId: target.accountId, callGateway })
        }
      },
    })
    const onAuthenticationFailure = error => {
      if (runtime.failed) return
      runtime.failed = true
      markCredentialRetry(target.id, credentials.fingerprint)
      log({ channel: 'wecom', action: 'transport_error', httpStatus: error?.status ?? 0 })
      queueMicrotask(() => { void stopWeComMode(target.id) })
    }
    try {
      transport = startWeComTransport({
        WSClient, botId: credentials.botId, secret: credentials.secret,
        allowedSenderId: peer.senderId, botDisplayName, groups, ...bridge,
        onOnline: (...args) => {
          credentialRetryAt.delete(target.id)
          return bridge.onOnline(...args)
        },
        onError: onAuthenticationFailure,
      })
    } catch (error) {
      await bridge.stop()
      onAuthenticationFailure(error)
      throw error
    }
    transports.add(transport)
    runtime.transport = transport
    runtime.bridge = bridge
    return {
      providerAccountId: credentials.botId,
      async stop() {
        if (transport) {
          const closed = transport.stop()
          if (!closed) return false
          transports.delete(transport)
          transport = null
        }
        await bridge.stop()
        return true
      },
    }
  }

  async function recoverRevocation(target) {
    if (target.status !== 'revoking' || !target.accountId) return
    const now = Date.now()
    if (now - (lastRevocationAttempt.get(target.id) || 0) < 10_000) return
    lastRevocationAttempt.set(target.id, now)
    const client = clientFor(target)
    try {
      const { data } = await client.request('GET', statePath(target.id))
      if (data.status !== 'revoking') return
      if (data.retainLocalConfiguration !== true) {
        await clearWeComBotCredentials({ configPath, botId: target.accountId, callGateway })
      }
      const { data: confirmed } = await client.request('PUT', statePath(target.id), {
        authorizationVersion: data.authorizationVersion,
        providerAccountId: target.accountId,
        gatewayVersion,
        pluginVersion: target.gatewayPluginVersion || 'revocation-recovery',
        observedState: 'revocation_confirmed',
        capabilities: {},
      })
      if (confirmed.status !== 'revoked') throw new Error('工作台尚未确认撤销。')
      log({ channel: 'wecom', action: 'gateway_revocation_confirmed' })
    } catch (error) {
      log({ channel: 'wecom', action: 'gateway_revocation_pending', httpStatus: error.status ?? 0 })
    }
  }

  async function reconcileWeCom(target) {
    const existing = wecomModes.current
    if (!target) {
      await stopWeComMode(existing?.targetId)
      if (wecomError && lastWeComTargetError !== wecomError.message) {
        log({ channel: 'wecom', action: 'target_unavailable' })
        lastWeComTargetError = wecomError.message
      }
      return
    }
    lastWeComTargetError = null
    if (revokedStates.has(target.status)) {
      if (existing?.targetId === target.id && existing.mode === 'authorized' && target.status === 'revoking') return
      const closed = await stopWeComMode(existing?.targetId)
      if (closed && target.status === 'revoking') await recoverRevocation(target)
      return
    }

    if (!sourceTimeAllowed) {
      if (lastSourceTimeGateTarget !== target.id) {
        log({ channel: 'wecom', action: 'live_source_time_gate_closed' })
        lastSourceTimeGateTarget = target.id
      }
      await stopWeComMode(existing?.targetId)
      return
    }

    const client = clientFor(target)
    let binding
    const reuseAuthorizedRuntime = existing?.targetId === target.id && existing.mode === 'authorized'
      && ['enabled', 'disabled'].includes(target.status)
    if (reuseAuthorizedRuntime) {
      binding = { phase: 'authorized' }
    } else {
      try {
        binding = await getBinding(client, target)
      } catch (error) {
        log({ channel: 'wecom', action: 'binding_status_unavailable', httpStatus: error.status ?? 0 })
        await stopWeComMode(existing?.targetId)
        return
      }
    }

    const desiredMode = selectWeComRuntimeMode(target, binding)
    if (!desiredMode) {
      await stopWeComMode(existing?.targetId)
      return
    }
    const credentials = readCredentialsSafely()
    if (!credentials) {
      await stopWeComMode(existing?.targetId)
      if (desiredMode === 'challenge' && binding) {
        await reportBinding(target, binding, 'awaiting_credentials', target.accountId || undefined,
          target.gatewayPluginVersion || undefined)
      }
      return
    }

    if (target.accountId && target.accountId !== credentials.botId) {
      await stopWeComMode(existing?.targetId)
      if (desiredMode === 'challenge' && binding) {
        await reportBinding(target, binding, 'awaiting_credentials', target.accountId,
          target.gatewayPluginVersion || undefined)
      }
      log({ channel: 'wecom', action: 'configured_bot_mismatch' })
      return
    }

    if (desiredMode === 'challenge') {
      if (!canRetryCredentials(target.id, credentials.fingerprint)) {
        await stopWeComMode(existing?.targetId)
        await reportBinding(target, binding, 'awaiting_credentials', credentials.botId, undefined)
        return
      }

      const identity = `${binding.authorizationVersion}/${credentials.fingerprint}`
      const sameBindingRuntime = existing?.targetId === target.id && existing.mode === 'challenge'
        && existing.identity === identity
      if (!sameBindingRuntime) {
        const ownership = await ensureWeComOwnership(target, credentials)
        if (ownership !== 'exclusive') {
          await stopWeComMode(existing?.targetId)
          await reportBinding(target, binding, ownership === 'conflict' ? 'provider_conflict' : 'offline', credentials.botId)
          log({ channel: 'wecom', action: ownership === 'conflict'
            ? 'provider_ownership_conflict' : 'provider_ownership_unavailable' })
          return
        }
        await reportBinding(target, binding, 'connecting', credentials.botId)
      }

      let sdk
      try {
        sdk = currentCompanySdk()
      } catch {
        await stopWeComMode(existing?.targetId)
        await reportBinding(target, binding, 'awaiting_credentials', credentials.botId, undefined)
        log({ channel: 'wecom', action: 'plugin_unavailable' })
        return
      }
      const runtimeContext = { target, binding, credentials, pluginVersion: sdk.pluginVersion,
        WSClient: sdk.WSClient, client, identity }
      const handle = await wecomModes.reconcile({ targetId: target.id, mode: 'challenge', identity,
        context: runtimeContext })
      if (!handle) return
      if (bindingRuntime?.targetId === target.id && bindingRuntime.online
          && Date.now() - bindingRuntime.lastHeartbeatAt >= 2_000) {
        const reported = await reportBinding(target, binding, 'online', credentials.botId,
          sdk.pluginVersion, true)
        if (reported) bindingRuntime.lastHeartbeatAt = Date.now()
      }
      return
    }

    if (desiredMode !== 'authorized' || !['enabled', 'disabled'].includes(target.status) || !target.accountId) {
      await stopWeComMode(existing?.targetId)
      return
    }

    if (!canRetryCredentials(target.id, credentials.fingerprint)) {
      await stopWeComMode(existing?.targetId)
      return
    }

    const peer = readWeComPeer(dataDir, target.id)
    if (!peer) {
      await stopWeComMode(existing?.targetId)
      log({ channel: 'wecom', action: 'verified_private_peer_unavailable' })
      return
    }
    let sdk
    try {
      sdk = currentCompanySdk()
    } catch {
      await stopWeComMode(existing?.targetId)
      log({ channel: 'wecom', action: 'plugin_unavailable' })
      return
    }
    const identity = `${target.id}/${credentials.fingerprint}/${peer.senderId}/${sdk.pluginVersion}`
    const sameAuthorizedRuntime = existing?.targetId === target.id && existing.mode === 'authorized'
      && existing.identity === identity
    if (!sameAuthorizedRuntime) {
      const ownership = await ensureWeComOwnership(target, credentials, true)
      if (ownership !== 'exclusive') {
        await stopWeComMode(existing?.targetId)
        log({ channel: 'wecom', action: ownership === 'conflict'
          ? 'provider_ownership_conflict' : 'provider_ownership_unavailable' })
        return
      }
    }

    let groupConfig = { groups: [] }
    try {
      groupConfig = readWeComGroups(dataDir, credentials.botId, peer.senderId)
    } catch {
      log({ channel: 'wecom', action: 'group_config_invalid', path: 'config/wecom-groups.json' })
    }
    const runtimeContext = { target, credentials, pluginVersion: sdk.pluginVersion, WSClient: sdk.WSClient,
      client, identity, groups: groupConfig.groups, botDisplayName: groupConfig.botDisplayName }
    await wecomModes.reconcile({ targetId: target.id, mode: 'authorized', identity, context: runtimeContext })
  }

  try {
    const runtimeLock = openDataDirectory(join(dataDir, 'direct-bridge-runtime'))
    release = () => runtimeLock.close()

    if (personal) {
      const personalPlugin = installedPlugin(projects, 'tencent-weixin-openclaw-weixin-', '@tencent-weixin/openclaw-weixin')
      const initialOwnership = await checkOwnership(false)
      if (initialOwnership === 'conflict') throw new Error('须先在 Gateway 停止个人微信测试账号的原收发进程。')
      if (initialOwnership === 'unavailable') throw new Error('无法核验 OpenClaw 中个人微信测试账号的运行状态。')

      const { account, accountId, personalDir, verifiedAt } = personal
      const personalBridge = bridgeFor(initialTargets.wechat, { providerAccountId: accountId, senderId: account.userId,
        pluginVersion: personalPlugin.version, verifiedAt })
      const personalTransport = startWeChatTransport({ accountId, baseUrl: account.baseUrl, token: account.token,
        cursorPath: join(personalDir, 'accounts', `${accountId}.sync.json`), allowedSenderId: account.userId,
        signal, ...personalBridge, onError: error => log({ channel: 'wechat', action: 'transport_error',
          code: typeof error?.code === 'string' && /^WECHAT_[A-Z_]+$/u.test(error.code) ? error.code : undefined }) })
      transports.add(personalTransport)
      void personalTransport.done.then(stop, stop)
    }
    log({ action: 'live_bridge_started' })
    if (wecomError) log({ channel: 'wecom', action: 'target_unavailable' })

    while (!signal.aborted) {
      await delay(2_000, undefined, { signal })
      try {
        const currentTargets = readTargets(dataDir, bridgeKeys, weComOnly)
        wecom = currentTargets.wecom
        wecomError = currentTargets.wecomError
        await reconcileWeCom(wecom)
      } catch (error) {
        await stopWeComMode(wecomModes.current?.targetId)
        log({ channel: 'wecom', action: 'reconcile_failed', httpStatus: error.status ?? 0 })
      }

      if (Date.now() - ownershipCheckedAt >= 30_000) {
        if (personal) {
          const personalOwnership = await checkOwnership(false)
          if (personalOwnership !== 'exclusive') {
            log({ channel: 'wechat', action: personalOwnership === 'conflict'
              ? 'provider_ownership_changed' : 'provider_ownership_unavailable' })
            break
          }
        }
        const runtime = wecomModes.current
        if (runtime) {
          const ownership = await checkOwnership(true, runtime.providerAccountId)
          ownershipCheckedAt = Date.now()
          ownershipTargetId = runtime.targetId
          ownershipResult = ownership
          if (ownership !== 'exclusive') {
            log({ channel: 'wecom', action: ownership === 'conflict'
              ? 'provider_ownership_changed' : 'provider_ownership_unavailable' })
            const closed = await stopWeComMode(runtime.targetId)
            if (closed && runtime.mode === 'challenge') {
              try {
                const target = readTargets(dataDir, bridgeKeys, weComOnly).wecom
                if (target?.id === runtime.targetId) {
                  const bindingClient = clientFor(target)
                  const binding = await getBinding(bindingClient, target).catch(() => null)
                  if (binding) await reportBinding(target, binding,
                    ownership === 'conflict' ? 'provider_conflict' : 'offline', runtime.providerAccountId)
                }
              } catch (error) {
                log({ channel: 'wecom', action: 'binding_ownership_report_failed', httpStatus: error.status ?? 0 })
              }
            }
          }
        } else {
          ownershipCheckedAt = Date.now()
        }
      }
    }
  } catch (error) {
    if (!signal.aborted || error.name !== 'AbortError') throw error
  } finally {
    stop()
    await wecomModes.stop()
    await Promise.allSettled([...transports].map(transport => Promise.resolve().then(() => transport.stop())))
    await Promise.allSettled(localBridges.map(bridge => bridge.stop()))
    release?.()
    for (const event of stopSignals) process.off(event, stop)
    log({ action: 'live_bridge_stopped' })
  }
}

main().catch(error => {
  console.error(error.code ? '实时桥接无法启动。请检查当前 Gateway、密钥范围和本机运行配置。' : error.message)
  process.exitCode = 1
})

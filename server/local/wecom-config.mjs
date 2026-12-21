import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { existsSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { isProviderId } from '../core/validation.mjs'

const cleanupFailureMessage = '企微 Bot 凭据未能安全清理。'
const saveConflictMessage = '企微本机配置已变化或与当前连接不一致，请检查后重试。'
const saveUnavailableMessage = 'OpenClaw Gateway 暂时无法安全更新企微配置，请检查 Gateway 后重试。'
const appliedVerificationTimeoutMs = 5_000
const appliedVerificationIntervalMs = 250
const appliedVerificationGetTimeoutMs = 2_000
const appliedVerificationMaxAttempts = 6

class LocalConfigurationGuardError extends Error {}

export class WeComLocalConfigurationError extends Error {
  constructor(kind = 'unavailable') {
    const conflict = kind === 'conflict'
    super(conflict ? saveConflictMessage : saveUnavailableMessage)
    this.name = 'WeComLocalConfigurationError'
    this.code = conflict ? 'WECOM_LOCAL_CONFIG_CONFLICT' : 'WECOM_LOCAL_CONFIG_UNAVAILABLE'
    this.statusCode = conflict ? 409 : 503
    this.retryable = !conflict
  }
}

function cleanupFailure() {
  return new LocalConfigurationGuardError(cleanupFailureMessage)
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isRevisionHash(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 512
    && value.trim() === value
    && !/[\u0000-\u0020\u007f]/u.test(value)
}

function isLocalAbsolutePath(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) return false
  if (value.startsWith('\\\\') || value.startsWith('//')) return false
  return true
}

function canonicalPath(value) {
  const normalized = resolve(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function validateGatewaySnapshot(snapshot, configPath) {
  if (!isRecord(snapshot)
      || snapshot.exists !== true
      || snapshot.valid !== true
      || !isLocalAbsolutePath(snapshot.path)
      || canonicalPath(snapshot.path) !== canonicalPath(configPath)
      || !isRevisionHash(snapshot.hash)
      || !isRevisionHash(snapshot.configRevisionHash)
      || !isRevisionHash(snapshot.appliedConfigHash)) {
    throw cleanupFailure()
  }

  return snapshot
}

async function readLocalConfig(configPath) {
  const file = await lstat(configPath)
  if (!file.isFile() || file.isSymbolicLink()) throw cleanupFailure()
  return readFile(configPath, 'utf8')
}

async function readGatewayConfig(configPath, callGateway, { timeoutMs } = {}) {
  const raw = await readLocalConfig(configPath)
  const snapshot = validateGatewaySnapshot(await callGateway('config.get', {}, timeoutMs === undefined ? undefined : { timeoutMs }), configPath)
  if (raw !== await readLocalConfig(configPath)) throw cleanupFailure()
  const config = JSON.parse(raw.replace(/^\uFEFF/u, ''))
  if (!isRecord(config) || config.gateway?.mode === 'remote' || Object.hasOwn(config, '$include')) throw cleanupFailure()
  return { snapshot, config }
}

function wecomSection(config) {
  if (config.channels === undefined) return null
  if (!isRecord(config.channels) || Object.hasOwn(config.channels, '$include')) throw cleanupFailure()

  const wecom = config.channels.wecom
  if (wecom === undefined) return null
  if (!isRecord(wecom) || Object.hasOwn(wecom, '$include') || Object.hasOwn(wecom, 'accounts')) throw cleanupFailure()
  return wecom
}

function hasCredentials(config) {
  const wecom = wecomSection(config)
  return Boolean(wecom && (Object.hasOwn(wecom, 'botId') || Object.hasOwn(wecom, 'secret')))
}

function verifySingleBotTarget(config, botId) {
  const wecom = wecomSection(config)
  if (!wecom) return false

  const hasBotId = Object.hasOwn(wecom, 'botId')
  const hasSecret = Object.hasOwn(wecom, 'secret')
  if (!hasBotId && !hasSecret) return false
  if (!hasBotId || wecom.botId !== botId) throw cleanupFailure()
  return true
}

function verifyAppliedRevision(snapshot) {
  if (snapshot.configRevisionHash !== snapshot.appliedConfigHash) throw cleanupFailure()
}

/**
 * Confirm that one approved local Bot is configured but paused in the Gateway.
 * The installed SDK exposes both the disk configuration and its resolved view.
 * Require the selected Bot and paused state to agree in both views.
 */
export async function verifyPausedWeComReceiver({ configPath, botId, callGateway } = {}) {
  try {
    if (!isLocalAbsolutePath(configPath) || !isProviderId(botId) || botId.trim() !== botId
        || typeof callGateway !== 'function') return false

    const { snapshot, config } = await readGatewayConfig(configPath, callGateway)
    verifyAppliedRevision(snapshot)
    const localWecom = wecomSection(config)
    const resolvedWecom = wecomSection(snapshot.resolved)
    return Boolean(localWecom && resolvedWecom
      && localWecom.botId === botId && resolvedWecom.botId === botId
      && typeof localWecom.secret === 'string' && localWecom.secret.trim()
      && typeof resolvedWecom.secret === 'string' && resolvedWecom.secret.trim()
      && (localWecom.connectionMode === undefined || localWecom.connectionMode === 'websocket')
      && (resolvedWecom.connectionMode === undefined || resolvedWecom.connectionMode === 'websocket')
      && localWecom.enabled === false && resolvedWecom.enabled === false)
  } catch {
    return false
  }
}

function credentialsValid(botId, secret) {
  return isProviderId(botId)
    && botId.trim() === botId
    && typeof secret === 'string'
    && secret.length > 0
    && secret.length <= 4096
    && secret.trim().length > 0
    && secret.isWellFormed()
    && !secret.includes('\0')
}

function classifySaveFailure(error) {
  return error instanceof LocalConfigurationGuardError ? 'conflict' : 'unavailable'
}

function saveFailure(kind = 'unavailable') {
  return new WeComLocalConfigurationError(kind)
}

function expectedWeComConfig(config, botId, secret) {
  const wecom = wecomSection(config)
  if (wecom && ((Object.hasOwn(wecom, 'botId') && wecom.botId !== botId)
      || (Object.hasOwn(wecom, 'secret') && !Object.hasOwn(wecom, 'botId')))) {
    throw cleanupFailure()
  }
  return {
    botId,
    secret,
    connectionMode: 'websocket',
    // The live bridge owns the pilot's WebSocket receive path. Leaving OpenClaw's
    // native receiver enabled creates a second owner and blocks binding proof.
    enabled: false,
  }
}

function exactTargetConfig(config, expected) {
  const wecom = wecomSection(config)
  return Boolean(wecom
    && wecom.botId === expected.botId
    && wecom.secret === expected.secret
    && wecom.connectionMode === expected.connectionMode
    && wecom.enabled === expected.enabled)
}

function hasDifferentBotTarget(config, expected) {
  const wecom = wecomSection(config)
  return Boolean(wecom && Object.hasOwn(wecom, 'botId') && wecom.botId !== expected.botId)
}

async function verifyAppliedWeComConfig({ configPath, callGateway, expected, timeoutMs = appliedVerificationTimeoutMs }) {
  const deadline = Date.now() + timeoutMs
  let sawDifferentBot = false
  let attempts = 0
  while (attempts < appliedVerificationMaxAttempts) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    attempts++
    try {
      const { snapshot, config } = await readGatewayConfig(configPath, callGateway, {
        timeoutMs: Math.max(1, Math.min(appliedVerificationGetTimeoutMs, remaining)),
      })
      if (hasDifferentBotTarget(config, expected)) sawDifferentBot = true
      if (exactTargetConfig(config, expected)
          && snapshot.configRevisionHash === snapshot.appliedConfigHash) return
    } catch (error) {
      // The Gateway can be restarting after config.patch. Continue only for
      // transport/read failures; local path and config guards fail closed now.
      if (error instanceof LocalConfigurationGuardError) throw error
    }

    const backoffMs = Math.min(appliedVerificationIntervalMs * 2 ** (attempts - 1), 1_000)
    const waitMs = Math.min(backoffMs, deadline - Date.now())
    if (waitMs > 0) await new Promise(resolveDelay => setTimeout(resolveDelay, waitMs))
  }
  if (sawDifferentBot) throw cleanupFailure()
  throw saveFailure()
}

/**
 * Save pilot credentials through the local Gateway's revision-guarded config.patch.
 * Inject callGateway in focused tests; the production writer supplies the public SDK.
 */
export async function saveWeComBotCredentials({ configPath, botId, secret, callGateway } = {}) {
  let stage = 'unavailable'
  try {
    if (!isLocalAbsolutePath(configPath) || !credentialsValid(botId, secret)
        || typeof callGateway !== 'function') throw new Error()

    const { snapshot: before, config } = await readGatewayConfig(configPath, callGateway)
    stage = 'conflict'
    const patchSection = expectedWeComConfig(config, botId, secret)
    if (exactTargetConfig(config, patchSection)) {
      stage = 'unavailable'
      if (before.configRevisionHash === before.appliedConfigHash) return
      await verifyAppliedWeComConfig({ configPath, callGateway, expected: patchSection })
      return
    }

    const patch = { channels: { wecom: patchSection } }
    stage = 'unavailable'
    try {
      await callGateway('config.patch', {
        raw: JSON.stringify(patch),
        baseHash: before.hash,
        response: 'summary',
      })
    } catch (error) {
      // A definite Gateway request rejection cannot have committed. Do not poll
      // or retry it. For transport/availability ambiguity, accept only an exact,
      // applied result. Never replay a credential-bearing patch automatically.
      if (error?.gatewayCode === 'INVALID_REQUEST') throw cleanupFailure()
      stage = 'unavailable'
      await verifyAppliedWeComConfig({ configPath, callGateway, expected: patchSection })
      return
    }

    stage = 'unavailable'
    await verifyAppliedWeComConfig({ configPath, callGateway, expected: patchSection })
  } catch (error) {
    if (error instanceof WeComLocalConfigurationError) throw error
    throw saveFailure(classifySaveFailure(error) === 'conflict' || stage === 'conflict' ? 'conflict' : 'unavailable')
  }
}

export async function clearWeComBotCredentials({ configPath, botId, callGateway } = {}) {
  try {
    if (!isLocalAbsolutePath(configPath)
        || typeof botId !== 'string'
        || !botId.trim()
        || botId.trim() !== botId
        || typeof callGateway !== 'function') {
      throw cleanupFailure()
    }

    const { snapshot: before, config } = await readGatewayConfig(configPath, callGateway)
    const targetExists = verifySingleBotTarget(config, botId)

    if (!targetExists) {
      verifyAppliedRevision(before)
      return
    }

    const patch = {
      channels: {
        wecom: {
          botId: null,
          secret: null,
        },
      },
    }
    await callGateway('config.patch', {
      raw: JSON.stringify(patch),
      baseHash: before.hash,
      response: 'summary',
    })

    const { snapshot: after, config: updatedConfig } = await readGatewayConfig(configPath, callGateway)
    if (hasCredentials(updatedConfig)) throw cleanupFailure()
    verifyAppliedRevision(after)
  } catch {
    throw cleanupFailure()
  }
}

function resolveConfigPath(env) {
  const stateDir = env.OPENCLAW_STATE_DIR || join(homedir(), '.openclaw')
  const configPath = env.OPENCLAW_CONFIG_PATH || join(stateDir, 'openclaw.json')
  if (!isLocalAbsolutePath(stateDir) || !isLocalAbsolutePath(configPath)) throw saveFailure('conflict')
  return configPath
}

function gatewayUrl(configPath) {
  return readLocalConfig(configPath).then(raw => {
    let config
    try {
      config = JSON.parse(raw.replace(/^\uFEFF/u, ''))
    } catch {
      throw saveFailure('conflict')
    }
    if (!isRecord(config) || config.gateway?.mode === 'remote' || Object.hasOwn(config, '$include')) {
      throw saveFailure('conflict')
    }
    const port = config.gateway?.port ?? 18789
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw saveFailure('conflict')
    return `ws://127.0.0.1:${port}`
  })
}

async function loadGatewayRuntime(entryPath) {
  const require = createRequire(entryPath)
  const sdkPath = require.resolve('openclaw/plugin-sdk/gateway-runtime')
  const sdk = await import(pathToFileURL(sdkPath).href)
  if (typeof sdk.callGatewayFromCli !== 'function') throw new Error()
  return sdk.callGatewayFromCli
}

function createLocalGatewayConfigClient({ env, callGatewayFromCli }) {
  if (process.platform !== 'win32' || typeof env.APPDATA !== 'string' || !env.APPDATA.trim()) return undefined
  const entryPath = join(env.APPDATA, 'npm', 'node_modules', 'openclaw', 'openclaw.mjs')
  if (!existsSync(entryPath)) return undefined
  let sdkPromise

  return async () => {
    const configPath = resolveConfigPath(env)
    const expectUrl = await gatewayUrl(configPath)
    const call = callGatewayFromCli ?? (await (sdkPromise ??= loadGatewayRuntime(entryPath)))
    const callGateway = (method, params, options) => call(method, {
      expectUrl,
      timeout: String(Math.max(1, Math.floor(options?.timeoutMs ?? 10_000))),
      json: true,
    }, params, {
      scopes: ['operator.admin'],
      progress: false,
    })
    return { configPath, callGateway }
  }
}

/**
 * Return a configured local credential writer, or undefined when OpenClaw is not
 * installed in this Windows environment. The function keeps credentials in memory
 * and talks directly to the local Gateway; it never uses command-line arguments.
 */
export function createLocalWeComCredentialsWriter({ env = process.env, callGatewayFromCli } = {}) {
  const createClient = createLocalGatewayConfigClient({ env, callGatewayFromCli })
  if (!createClient) return undefined

  return async ({ botId, secret } = {}) => {
    try {
      const { configPath, callGateway } = await createClient()
      return await saveWeComBotCredentials({ configPath, botId, secret, callGateway })
    } catch (error) {
      if (error instanceof WeComLocalConfigurationError) throw error
      throw saveFailure()
    }
  }
}

/** Return a local verifier for the current OpenClaw Bot, or undefined off-host. */
export function createLocalWeComPauseVerifier({ env = process.env, callGatewayFromCli } = {}) {
  const createClient = createLocalGatewayConfigClient({ env, callGatewayFromCli })
  if (!createClient) return undefined

  return async ({ botId } = {}) => {
    try {
      const { configPath, callGateway } = await createClient()
      return await verifyPausedWeComReceiver({ configPath, botId, callGateway })
    } catch {
      return false
    }
  }
}

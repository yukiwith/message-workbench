import { execFile } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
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
import { startWeComTransport } from '../server/bridge/wecom-transport.mjs'
import { startWeChatTransport } from '../server/bridge/wechat-transport.mjs'
import { isProviderId } from '../server/core/validation.mjs'
import { localConfig, openDataDirectory } from '../server/local/directory.mjs'
import { checkProviderOwnership } from './live-provider-ownership.mjs'

const run = promisify(execFile)
const readJson = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, ''))
const log = data => console.log(JSON.stringify({ at: new Date().toISOString(), ...data }))

function installedPlugin(projects, prefix, packageName) {
  const candidates = readdirSync(projects, { withFileTypes: true })
    .filter(item => item.isDirectory() && item.name.startsWith(prefix))
  if (candidates.length !== 1) throw new Error(`无法唯一定位已安装的 ${packageName}。`)
  const manifestPath = join(projects, candidates[0].name, 'node_modules', packageName, 'package.json')
  const { name, version } = readJson(manifestPath)
  if (name !== packageName || typeof version !== 'string') throw new Error('已安装的渠道插件信息无效。')
  return { version, require: createRequire(manifestPath) }
}

function readTargets(dataDir) {
  const keys = loadBridgeKeys(dataDir)
  const db = new DatabaseSync(join(dataDir, 'workbench.sqlite'), { readOnly: true })
  try {
    const lookup = db.prepare(`SELECT c.channel, c.provider_account_id AS accountId,
      c.status, c.workspace_id AS workspaceId FROM connections c WHERE c.id = ?`)
    const targets = new Map()
    for (const [keyId, { secret, connectionIds }] of keys) {
      if (connectionIds.size !== 1) throw new Error('实测桥接的每把密钥须限定一条连接。')
      const [id] = connectionIds
      const connection = lookup.get(id)
      if (!connection || !['wecom', 'wechat'].includes(connection.channel) || targets.has(connection.channel)
          || !['binding_pending', 'disabled', 'enabled'].includes(connection.status)) {
        throw new Error('实测桥接需要两路各自唯一且未撤回的本机连接。')
      }
      targets.set(connection.channel, { ...connection, id, keyId, secret })
    }
    const wecom = targets.get('wecom')
    const wechat = targets.get('wechat')
    if (!wecom || !wechat || wecom.workspaceId !== wechat.workspaceId) {
      throw new Error('实测的两路连接须位于同一工作区。')
    }
    const direct = db.prepare(`SELECT s.provider_sender_id AS senderId,
        min(s.verified_at, a.verified_at) AS verifiedAt
      FROM sender_mappings s JOIN conversation_access a
        ON a.connection_id = s.connection_id AND a.provider_conversation_id = s.provider_sender_id
      WHERE s.connection_id = ? AND a.type = 'direct'`).all(wecom.id)
    if (direct.length !== 1) throw new Error('企微须先核验唯一的本人私聊。')
    const [peer] = direct
    return { wecom: { ...wecom, ...peer, verifiedAt: new Date(peer.verifiedAt).toISOString() }, wechat }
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

async function main() {
  if (process.platform !== 'win32' || !process.env.APPDATA) throw new Error('实测入口需要 Windows 上已配置的 OpenClaw。')
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('实时桥接需要正常的 TLS 证书验证。')
  if (process.env.WB_WECOM_ALLOW_LIVE_WITHOUT_SOURCE_TIME !== '1') {
    throw new Error('企微实时私聊仍须明确获准采用临时的无原发时间验收口径。')
  }

  const { port, dataDir } = localConfig()
  const { wecom, wechat } = readTargets(dataDir)
  const clawDir = process.env.OPENCLAW_STATE_DIR || join(homedir(), '.openclaw')
  const configPath = process.env.OPENCLAW_CONFIG_PATH || join(clawDir, 'openclaw.json')
  if (!isAbsolute(clawDir) || !isAbsolute(configPath)) throw new Error('OpenClaw 的运行路径须为本机绝对路径。')
  const config = readJson(configPath)
  const company = config.channels?.wecom
  if (company?.botId !== wecom.accountId || company.accounts || (company.connectionMode && company.connectionMode !== 'websocket')
      || typeof company.secret !== 'string' || !company.secret) throw new Error('当前企微账号与已核验机器人不一致。')
  let groupConfig = { groups: [] }
  try {
    groupConfig = readWeComGroups(dataDir, company.botId, wecom.senderId)
  } catch {
    log({ channel: 'wecom', action: 'group_config_invalid', path: 'config/wecom-groups.json' })
  }
  const { botDisplayName, groups } = groupConfig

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
  const personalPeerVerifiedAt = verifiedWeChatPeer(personalDir, accountId, account.userId)

  const clawCli = join(process.env.APPDATA, 'npm', 'node_modules', 'openclaw', 'openclaw.mjs')
  const childOptions = { windowsHide: true, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 }
  const { stdout: versionText } = await run(process.execPath, [clawCli, '--version'], childOptions)
  const gatewayVersion = versionText.trim()

  const projects = join(clawDir, 'npm', 'projects')
  const companyPlugin = installedPlugin(projects, 'wecom-wecom-openclaw-plugin-', '@wecom/wecom-openclaw-plugin')
  const personalPlugin = installedPlugin(projects, 'tencent-weixin-openclaw-weixin-', '@tencent-weixin/openclaw-weixin')
  const { WSClient } = companyPlugin.require('@wecom/aibot-node-sdk')
  if (typeof WSClient !== 'function') throw new Error('已安装的企微 SDK 缺少 WebSocket 客户端。')

  const origin = `http://127.0.0.1:${port}`
  const localBridges = []
  const transports = []
  const controller = new AbortController()
  const { signal } = controller
  const stop = () => controller.abort()
  const stopSignals = ['SIGINT', 'SIGTERM', 'SIGBREAK']
  for (const event of stopSignals) process.on(event, stop)

  async function readStatus() {
    const { stdout } = await run(process.execPath,
      [clawCli, 'gateway', 'call', 'channels.status', '--timeout', '10000', '--json'],
      { ...childOptions, timeout: 15_000, signal })
    return JSON.parse(stdout)
  }
  const checkOwnership = () => checkProviderOwnership({ readStatus, wechatAccountId: accountId, signal, record: log })

  let release

  try {
    const runtimeLock = openDataDirectory(join(dataDir, 'direct-bridge-runtime'))
    release = () => runtimeLock.close()

    const initialOwnership = await checkOwnership()
    if (initialOwnership === 'conflict') throw new Error('须先在 Gateway 停止这两个测试账号的原收发进程。')
    if (initialOwnership === 'unavailable') throw new Error('无法核验 OpenClaw 中这两个测试账号的运行状态。')

    function bridgeFor(connection, source) {
      const client = createBridgeClient({ origin, keyId: connection.keyId, secret: connection.secret })
      const bridge = createLiveDirectBridge({ client, connectionId: connection.id, channel: connection.channel,
        gatewayVersion, record: log, ...source })
      localBridges.push(bridge)
      return bridge
    }

    const companyBridge = bridgeFor(wecom, { providerAccountId: company.botId, senderId: wecom.senderId,
      pluginVersion: companyPlugin.version, verifiedAt: wecom.verifiedAt, acceptUndatedLiveWeCom: true, groups })
    const personalBridge = bridgeFor(wechat, { providerAccountId: accountId, senderId: account.userId,
      pluginVersion: personalPlugin.version, verifiedAt: personalPeerVerifiedAt })
    const companyTransport = startWeComTransport({ WSClient, botId: company.botId, secret: company.secret,
      allowedSenderId: wecom.senderId, botDisplayName, groups, ...companyBridge,
      onError: () => log({ channel: 'wecom', action: 'transport_error' }) })
    transports.push(companyTransport)

    const personalTransport = startWeChatTransport({ accountId, baseUrl: account.baseUrl, token: account.token,
      cursorPath: join(personalDir, 'accounts', `${accountId}.sync.json`), allowedSenderId: account.userId,
      signal, ...personalBridge, onError: error => log({ channel: 'wechat', action: 'transport_error',
        code: typeof error?.code === 'string' && /^WECHAT_[A-Z_]+$/u.test(error.code) ? error.code : undefined }) })
    transports.push(personalTransport)
    void personalTransport.done.then(stop, stop)
    log({ action: 'live_bridge_started' })

    while (!signal.aborted) {
      await delay(30_000, undefined, { signal })
      const ownership = await checkOwnership()
      if (ownership === 'conflict') {
        log({ action: 'provider_ownership_changed' })
        break
      }
      if (ownership === 'unavailable') {
        log({ action: 'provider_ownership_unavailable' })
        throw new Error('连续无法核验 OpenClaw 渠道运行状态，桥接已停止。')
      }
    }
  } catch (error) {
    if (!signal.aborted || error.name !== 'AbortError') throw error
  } finally {
    stop()
    await Promise.allSettled(transports.map(transport => Promise.resolve().then(() => transport.stop())))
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

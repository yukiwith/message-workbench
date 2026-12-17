import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createBridgeClient } from '../server/bridge/client.mjs'
import { isProviderId } from '../server/core/validation.mjs'

const authMessage = '[default] Authentication successful'
const callbackPrefix = '[default] [server -> plugin] cmd=aibot_msg_callback, reqId='
const verificationChallengeLimit = 120
const verificationCallbackWindowMs = 15 * 60 * 1000

function readJson(contents) {
  return JSON.parse(contents.replace(/^\uFEFF/u, ''))
}

function checkGatewayEvidence(log, botId, gatewayStartedAt, configModifiedAt) {
  if (log.channel !== 'wecom' || !Array.isArray(log.lines) || !Number.isFinite(gatewayStartedAt)) {
    throw new Error('无法识别当前 Gateway 的企微日志。')
  }

  const records = log.lines.filter(record => record?.subsystem === 'channels/wecom')
  const authenticatedAt = Math.max(...records.filter(record => record.message === authMessage)
    .map(record => Date.parse(record.time)).filter(time => time >= gatewayStartedAt))
  if (!Number.isFinite(authenticatedAt)) throw new Error('当前 Gateway 进程缺少企微认证成功记录。')

  const verifiedAfter = Math.max(authenticatedAt, configModifiedAt)
  const callback = records.findLast(record => {
    if (typeof record.message !== 'string' || !record.message.startsWith(callbackPrefix)
        || !(Date.parse(record.time) >= verifiedAfter)) return false

    const bodyOffset = record.message.indexOf(', body=', callbackPrefix.length)
    if (bodyOffset < 0) return false
    try {
      const body = readJson(record.message.slice(bodyOffset + ', body='.length))
      return body?.aibotid === botId && body.chattype === 'single' && body.msgtype === 'text'
        && isProviderId(body.msgid) && isProviderId(body.from?.userid)
    } catch {
      return false
    }
  })

  if (!callback) throw new Error('认证后缺少与当前机器人一致的真实企微单聊回调。')
  return { authenticatedAt: new Date(authenticatedAt).toISOString(), callbackObservedAt: callback.time }
}

function readCallbackBody(record) {
  if (typeof record?.message !== 'string' || !record.message.startsWith(callbackPrefix)) return null
  const bodyOffset = record.message.indexOf(', body=', callbackPrefix.length)
  if (bodyOffset < 0) return null
  try {
    return JSON.parse(record.message.slice(bodyOffset + ', body='.length))
  } catch {
    return null
  }
}

function checkDirectChallengeEvidence(log, botId, gatewayStartedAt, configModifiedAt, challenge) {
  if (log.channel !== 'wecom' || !Array.isArray(log.lines)
      || !Number.isFinite(gatewayStartedAt) || !Number.isFinite(configModifiedAt)) {
    throw new Error('无法识别当前 Gateway 的企微日志或配置时间。')
  }

  const records = log.lines.filter(record => record?.subsystem === 'channels/wecom')
  const authenticatedAt = Math.max(...records.filter(record => record.message === authMessage)
    .map(record => Date.parse(record.time)).filter(time => time >= gatewayStartedAt))
  if (!Number.isFinite(authenticatedAt)) throw new Error('当前 Gateway 进程缺少企微认证成功记录。')

  const verifiedAfter = Math.max(authenticatedAt, configModifiedAt)
  const now = Date.now()
  const matches = records.filter(record => {
    const observedAt = Date.parse(record?.time)
    const age = now - observedAt
    if (!Number.isFinite(observedAt) || observedAt < verifiedAfter
        || age < 0 || age > verificationCallbackWindowMs) return false

    const body = readCallbackBody(record)
    const text = typeof body?.text === 'string' ? body.text : body?.text?.content
    if (body?.aibotid !== botId || body.chattype !== 'single' || body.msgtype !== 'text'
        || text !== challenge || !isProviderId(body.msgid)
        || !isProviderId(body.from?.userid)) return false
    if (Object.hasOwn(body, 'chatid') && body.chatid !== body.from.userid) return false

    return true
  })

  if (matches.length === 0) {
    throw new Error('15 分钟内未找到认证后与核验文本完全匹配的企微单聊回调，请重新发送核验文本。')
  }
  if (matches.length !== 1) {
    throw new Error('核验文本匹配到多条企微单聊回调，请使用新的核验文本后重试。')
  }

  const callback = matches[0]
  const body = readCallbackBody(callback)
  const providerId = body.from.userid
  const callbackObservedAt = new Date(Date.parse(callback.time)).toISOString()
  return {
    authenticatedAt: new Date(authenticatedAt).toISOString(),
    callbackObservedAt,
    providerConversationId: providerId,
    providerSenderId: providerId,
  }
}

function readVerificationChallenge() {
  const challenge = process.env.WB_WECOM_VERIFY_CHALLENGE
  if (typeof challenge !== 'string' || challenge.length === 0
      || challenge.trim().length === 0
      || [...challenge].length > verificationChallengeLimit) {
    throw new Error(`请设置 WB_WECOM_VERIFY_CHALLENGE 为 1 至 ${verificationChallengeLimit} 个字符的本轮私聊核验文本。`)
  }
  if (process.env.WB_WECOM_GATEWAY_RUNNING !== '1') {
    throw new Error('请先核对当前 Gateway RPC 与企微插件均已启用、配置并运行，再设置 WB_WECOM_GATEWAY_RUNNING=1。')
  }
  return challenge
}

async function verifyDirectBinding({ channel, configModifiedAt, log, gatewayStartedAt }) {
  const challenge = readVerificationChallenge()
  const evidence = checkDirectChallengeEvidence(log, channel.botId, gatewayStartedAt,
    configModifiedAt, challenge)
  const connectionId = process.env.WB_WECOM_BINDING_CONNECTION_ID
  const gatewayVersion = process.env.WB_WECOM_GATEWAY_VERSION
  const pluginVersion = process.env.WB_WECOM_PLUGIN_VERSION
  if (!isProviderId(connectionId) || !gatewayVersion || !pluginVersion) {
    throw new Error('缺少当前企微连接及 Gateway 和插件的实际版本。')
  }

  const client = createBridgeClient({
    origin: `http://127.0.0.1:${process.env.MESSAGE_WORKBENCH_PORT ?? '8787'}`,
    keyId: process.env.WB_WECOM_BINDING_KEY_ID,
    secret: process.env.WB_BRIDGE_WECOM_SECRET,
  })
  const path = `/bridge/v1/connections/${connectionId}/state`
  const { data: current } = await client.request('GET', path)
  if (current.status !== 'disabled') {
    throw new Error('当前企微连接不是已停用状态，拒绝上报在线状态。')
  }

  const { status, data } = await client.request('PUT', path, {
    authorizationVersion: current.authorizationVersion,
    providerAccountId: channel.botId,
    gatewayVersion,
    pluginVersion,
    observedState: 'online',
    capabilities: {},
    conversations: [{
      providerConversationId: evidence.providerConversationId,
      type: 'direct',
      verifiedAt: evidence.callbackObservedAt,
      displayName: '企微单聊核验',
    }],
    senders: [{
      providerSenderId: evidence.providerSenderId,
      verifiedAt: evidence.callbackObservedAt,
      displayName: '企微发送者核验',
    }],
  })
  console.log(JSON.stringify({
    httpStatus: status,
    previousStatus: current.status,
    currentStatus: data.status,
    gatewayRunningAttested: true,
    directChallengeMatched: true,
    authenticatedAt: evidence.authenticatedAt,
    callbackObservedAt: evidence.callbackObservedAt,
  }))
}

async function main() {
  const action = process.argv[2] ?? '--check'
  if (!['--check', '--bind', '--verify-direct'].includes(action) || process.argv.length > 3) {
    throw new Error('用法：OpenClaw 企微 JSON 日志 | node scripts/bind-existing-wecom.mjs [--check | --bind | --verify-direct]')
  }

  const configPath = process.env.OPENCLAW_CONFIG_PATH || join(homedir(), '.openclaw', 'openclaw.json')
  const channel = readJson(readFileSync(configPath, 'utf8')).channels?.wecom
  if (!isProviderId(channel?.botId) || channel.accounts || channel.enabled === false
      || (channel.connectionMode && channel.connectionMode !== 'websocket')) {
    throw new Error('需要当前 OpenClaw 启用的单账号企微长连接配置。')
  }

  const log = readJson(readFileSync(0, 'utf8'))
  const gatewayStartedAt = Date.parse(process.env.WB_WECOM_GATEWAY_STARTED_AT ?? '')
  const configModifiedAt = statSync(configPath).mtimeMs
  if (action === '--verify-direct') {
    await verifyDirectBinding({ channel, configModifiedAt, log, gatewayStartedAt })
    return
  }

  const evidence = checkGatewayEvidence(log, channel.botId, gatewayStartedAt, configModifiedAt)
  if (action === '--check') {
    console.log(JSON.stringify({ bindingEvidence: 'verified', ...evidence }))
    return
  }

  const connectionId = process.env.WB_WECOM_BINDING_CONNECTION_ID
  const gatewayVersion = process.env.WB_WECOM_GATEWAY_VERSION
  const pluginVersion = process.env.WB_WECOM_PLUGIN_VERSION
  if (!isProviderId(connectionId) || !gatewayVersion || !pluginVersion) {
    throw new Error('缺少当前企微连接及 Gateway 和插件的实际版本。')
  }

  const client = createBridgeClient({
    origin: `http://127.0.0.1:${process.env.MESSAGE_WORKBENCH_PORT ?? '8787'}`,
    keyId: process.env.WB_WECOM_BINDING_KEY_ID,
    secret: process.env.WB_BRIDGE_WECOM_SECRET,
  })
  const path = `/bridge/v1/connections/${connectionId}/state`
  const { data: current } = await client.request('GET', path)
  if (!['binding_pending', 'disabled'].includes(current.status)) {
    throw new Error('该连接当前状态不适合仅登记绑定。')
  }

  const { status, data } = await client.request('PUT', path, {
    authorizationVersion: current.authorizationVersion,
    providerAccountId: channel.botId,
    gatewayVersion,
    pluginVersion,
    observedState: 'bound',
    capabilities: {},
  })
  console.log(JSON.stringify({ httpStatus: status, previousStatus: current.status,
    currentStatus: data.status, authorizationVersion: data.authorizationVersion, ...evidence }))
}

main().catch(error => {
  console.error(error.status ? `桥接绑定请求失败（HTTP ${error.status}）。`
    : error instanceof SyntaxError ? '无法解析本机配置或 Gateway 日志。' : error.message)
  process.exitCode = 1
})

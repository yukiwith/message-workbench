import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  createLocalWeComCredentialsWriter,
  createLocalWeComPauseVerifier,
  WeComLocalConfigurationError,
  saveWeComBotCredentials,
  verifyPausedWeComReceiver,
} from '../server/local/wecom-config.mjs'

const botId = 'synthetic-wecom-bot'
const secret = 'synthetic-wecom-secret-never-output'

function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}

async function createFixture(t, {
  config = {
    gateway: { port: 18789 },
    channels: { telegram: { enabled: false } },
    agents: { defaults: { model: 'synthetic-model' } },
  },
  rpcPath,
  resolvedConfig,
  omitResolved = false,
  appliedMatchesRevision = true,
  delayAppliedReads = 0,
  rejectPatch = false,
  losePatchReply = false,
} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'workbench-wecom-config-'))
  const configPath = path.join(directory, 'openclaw.json')
  let configText = JSON.stringify(config, null, 2)
  await writeFile(configPath, configText, { encoding: 'utf8', mode: 0o600 })
  t.after(async () => rm(directory, { recursive: true, force: true }))

  let authoredHash = hash(configText)
  let configRevisionHash = `resolved-${authoredHash}`
  let appliedConfigHash = appliedMatchesRevision ? configRevisionHash : 'resolved-stale-revision'
  let pendingAppliedHash = null
  let staleAppliedReads = 0
  let patchCalls = 0
  let getCalls = 0
  const patchCallsReceived = []

  const callGateway = async (method, params = {}) => {
    if (method === 'config.get') {
      getCalls++
      const response = {
        exists: true,
        path: rpcPath ?? configPath,
        valid: true,
        hash: authoredHash,
        configRevisionHash,
        appliedConfigHash,
      }
      if (!omitResolved) response.resolved = resolvedConfig ?? JSON.parse(configText)
      if (staleAppliedReads > 0) {
        staleAppliedReads--
        return response
      }
      if (pendingAppliedHash) {
        appliedConfigHash = pendingAppliedHash
        pendingAppliedHash = null
        response.appliedConfigHash = appliedConfigHash
      }
      return response
    }

    if (method !== 'config.patch') throw new Error('Unexpected RPC method.')
    patchCalls++
    patchCallsReceived.push(params)
    if (rejectPatch) throw new Error(`Synthetic Gateway conflict includes ${secret}`)
    if (params.baseHash !== authoredHash) throw new Error(`Synthetic stale baseHash includes ${secret}`)
    assert.equal(params.response, 'summary')
    const patch = JSON.parse(params.raw)
    assert.deepEqual(Object.keys(patch), ['channels'])

    const currentConfig = JSON.parse(await readFile(configPath, 'utf8'))
    const existingWeCom = currentConfig.channels?.wecom ?? {}
    currentConfig.channels ??= {}
    currentConfig.channels.wecom = { ...existingWeCom, ...patch.channels.wecom }
    configText = JSON.stringify(currentConfig, null, 2)
    await writeFile(configPath, configText, 'utf8')

    authoredHash = hash(configText)
    configRevisionHash = `resolved-${authoredHash}`
    if (appliedMatchesRevision) {
      if (delayAppliedReads > 0) {
        pendingAppliedHash = configRevisionHash
        staleAppliedReads = delayAppliedReads
      } else {
        appliedConfigHash = configRevisionHash
      }
    }

    if (losePatchReply) throw new Error(`Synthetic lost response includes ${secret}`)
    return { changedPaths: Object.keys(patch.channels.wecom).map(key => `channels.wecom.${key}`) }
  }

  return {
    callGateway,
    configPath,
    get patchCalls() { return patchCalls },
    get getCalls() { return getCalls },
    patchCallsReceived,
  }
}

async function assertSafeFailure(promise, { code, statusCode } = {}) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof WeComLocalConfigurationError)
    assert.equal(error.code, code)
    assert.equal(error.statusCode, statusCode)
    assert.doesNotMatch(error.message, /synthetic-wecom-secret|synthetic-wecom-bot|openclaw\.json/u)
    assert.doesNotMatch(JSON.stringify(error), /synthetic-wecom-secret|synthetic-wecom-bot/u)
    return true
  })
}

test('revision-guarded save creates the single pilot target and preserves other config', async t => {
  const fixture = await createFixture(t)
  const original = JSON.parse(await readFile(fixture.configPath, 'utf8'))

  await saveWeComBotCredentials({ configPath: fixture.configPath, botId, secret, callGateway: fixture.callGateway })

  const config = JSON.parse(await readFile(fixture.configPath, 'utf8'))
  assert.deepEqual(config.channels.wecom, { botId, secret, connectionMode: 'websocket', enabled: false })
  assert.deepEqual(config.channels.telegram, original.channels.telegram)
  assert.deepEqual(config.gateway, original.gateway)
  assert.deepEqual(config.agents, original.agents)
  assert.equal(fixture.patchCalls, 1)
  assert.equal(fixture.getCalls, 2)
  assert.equal(fixture.patchCallsReceived[0].baseHash, hash(JSON.stringify(original, null, 2)))
  assert.equal(fixture.patchCallsReceived[0].response, 'summary')
  assert.deepEqual(JSON.parse(fixture.patchCallsReceived[0].raw), {
    channels: { wecom: { botId, secret, connectionMode: 'websocket', enabled: false } },
  })
})

test('repairs the Secret for the same Bot while preserving other WeCom options', async t => {
  const fixture = await createFixture(t, {
    config: {
      gateway: { port: 18789 },
      channels: { wecom: { botId, secret: 'old-synthetic-secret', allowedSenders: ['pilot-user'] } },
    },
  })

  await saveWeComBotCredentials({ configPath: fixture.configPath, botId, secret, callGateway: fixture.callGateway })

  const config = JSON.parse(await readFile(fixture.configPath, 'utf8'))
  assert.deepEqual(config.channels.wecom, {
    botId, secret, allowedSenders: ['pilot-user'], connectionMode: 'websocket', enabled: false,
  })
  assert.equal(fixture.patchCalls, 1)
})

test('a lost patch acknowledgement reconciles exact applied state without replay', async t => {
  const fixture = await createFixture(t, { losePatchReply: true })

  await saveWeComBotCredentials({ configPath: fixture.configPath, botId, secret, callGateway: fixture.callGateway })

  assert.equal(fixture.patchCalls, 1)
  assert.equal(fixture.getCalls, 2)
})

test('an acknowledged patch waits for the applied hash to stabilize', async t => {
  const fixture = await createFixture(t, { delayAppliedReads: 2 })

  await saveWeComBotCredentials({ configPath: fixture.configPath, botId, secret, callGateway: fixture.callGateway })

  assert.equal(fixture.patchCalls, 1)
  assert.equal(fixture.getCalls, 4)
})

test('refuses a different Bot, multi-account, or remote target before mutation', async t => {
  const differentBot = await createFixture(t, {
    config: { gateway: { port: 18789 }, channels: { wecom: { botId: 'other-synthetic-bot', secret: 'other' } } },
  })
  await assertSafeFailure(saveWeComBotCredentials({
    configPath: differentBot.configPath, botId, secret, callGateway: differentBot.callGateway,
  }), { code: 'WECOM_LOCAL_CONFIG_CONFLICT', statusCode: 409 })
  assert.equal(differentBot.patchCalls, 0)

  const multiAccount = await createFixture(t, {
    config: { gateway: { port: 18789 }, channels: { wecom: { accounts: { primary: { botId, secret } } } } },
  })
  await assertSafeFailure(saveWeComBotCredentials({
    configPath: multiAccount.configPath, botId, secret, callGateway: multiAccount.callGateway,
  }), { code: 'WECOM_LOCAL_CONFIG_CONFLICT', statusCode: 409 })
  assert.equal(multiAccount.patchCalls, 0)

  const remote = await createFixture(t, {
    config: { gateway: { mode: 'remote', port: 18789 }, channels: {} },
  })
  await assertSafeFailure(saveWeComBotCredentials({
    configPath: remote.configPath, botId, secret, callGateway: remote.callGateway,
  }), { code: 'WECOM_LOCAL_CONFIG_CONFLICT', statusCode: 409 })
  assert.equal(remote.patchCalls, 0)
})

test('rejects a mismatched config path and unapplied revision', async t => {
  const pathMismatch = await createFixture(t, { rpcPath: path.join(os.tmpdir(), 'other-openclaw.json') })
  await assertSafeFailure(saveWeComBotCredentials({
    configPath: pathMismatch.configPath, botId, secret, callGateway: pathMismatch.callGateway,
  }), { code: 'WECOM_LOCAL_CONFIG_CONFLICT', statusCode: 409 })
  assert.equal(pathMismatch.patchCalls, 0)

  const unapplied = await createFixture(t, { appliedMatchesRevision: false })
  await assertSafeFailure(saveWeComBotCredentials({
    configPath: unapplied.configPath, botId, secret, callGateway: unapplied.callGateway,
  }), { code: 'WECOM_LOCAL_CONFIG_UNAVAILABLE', statusCode: 503 })
  assert.equal(unapplied.patchCalls, 1)
})

test('Gateway patch failures are sanitized and never retry the credential write', async t => {
  const fixture = await createFixture(t, { rejectPatch: true })
  await assertSafeFailure(saveWeComBotCredentials({
    configPath: fixture.configPath, botId, secret, callGateway: fixture.callGateway,
  }), { code: 'WECOM_LOCAL_CONFIG_UNAVAILABLE', statusCode: 503 })
  assert.equal(fixture.patchCalls, 1)
  assert.ok(fixture.getCalls > 1 && fixture.getCalls <= 7)
  assert.equal(JSON.parse(await readFile(fixture.configPath, 'utf8')).channels.wecom, undefined)
})

test('a definitive revision rejection maps safely without reconciliation or replay', async t => {
  const fixture = await createFixture(t)
  const callGateway = async (method, params) => {
    if (method === 'config.patch') {
      fixture.patchCallsReceived.push(params)
      throw Object.assign(new Error(`Revision conflict contains ${secret}`), { gatewayCode: 'INVALID_REQUEST' })
    }
    return fixture.callGateway(method, params)
  }

  await assertSafeFailure(saveWeComBotCredentials({ configPath: fixture.configPath, botId, secret, callGateway }), {
    code: 'WECOM_LOCAL_CONFIG_CONFLICT', statusCode: 409,
  })
  assert.equal(fixture.patchCallsReceived.length, 1)
  assert.equal(fixture.getCalls, 1)
})

test('paused receiver proof requires the exact local Bot and applied resolved Gateway view', async t => {
  const fixture = await createFixture(t, { config: {
    gateway: { port: 18789 },
    channels: { wecom: { botId, secret, connectionMode: 'websocket', enabled: false } },
  } })

  assert.equal(await verifyPausedWeComReceiver({
    configPath: fixture.configPath, botId, callGateway: fixture.callGateway,
  }), true)

  const websocketDefault = await createFixture(t, { config: {
    gateway: { port: 18789 },
    channels: { wecom: { botId, secret, enabled: false } },
  } })
  assert.equal(await verifyPausedWeComReceiver({
    configPath: websocketDefault.configPath, botId, callGateway: websocketDefault.callGateway,
  }), true, '省略 connectionMode 时按现有桥接的 WebSocket 默认值判断')

  const otherBot = await createFixture(t, { config: {
    gateway: { port: 18789 },
    channels: { wecom: { botId: 'other-synthetic-bot', secret, connectionMode: 'websocket', enabled: false } },
  } })
  assert.equal(await verifyPausedWeComReceiver({
    configPath: otherBot.configPath, botId, callGateway: otherBot.callGateway,
  }), false)

  const resolvedEnabled = await createFixture(t, {
    config: { gateway: { port: 18789 },
      channels: { wecom: { botId, secret, connectionMode: 'websocket', enabled: false } } },
    resolvedConfig: { gateway: { port: 18789 },
      channels: { wecom: { botId, secret, connectionMode: 'websocket', enabled: true } } },
  })
  assert.equal(await verifyPausedWeComReceiver({
    configPath: resolvedEnabled.configPath, botId, callGateway: resolvedEnabled.callGateway,
  }), false)

  const mismatchedBot = await createFixture(t, {
    config: { gateway: { port: 18789 },
      channels: { wecom: { botId, secret, connectionMode: 'websocket', enabled: false } } },
    resolvedConfig: { gateway: { port: 18789 },
      channels: { wecom: { botId: 'other-synthetic-bot', secret, connectionMode: 'websocket', enabled: false } } },
  })
  assert.equal(await verifyPausedWeComReceiver({
    configPath: mismatchedBot.configPath, botId, callGateway: mismatchedBot.callGateway,
  }), false)
})

test('paused receiver proof rejects multi-account, remote, absent resolved, and unapplied configurations', async t => {
  for (const config of [
    { gateway: { port: 18789 }, channels: { wecom: { accounts: { primary: { botId, secret } } } } },
    { gateway: { mode: 'remote', port: 18789 },
      channels: { wecom: { botId, secret, connectionMode: 'websocket', enabled: false } } },
  ]) {
    const fixture = await createFixture(t, { config })
    assert.equal(await verifyPausedWeComReceiver({
      configPath: fixture.configPath, botId, callGateway: fixture.callGateway,
    }), false)
  }

  const noResolved = await createFixture(t, {
    config: { gateway: { port: 18789 },
      channels: { wecom: { botId, secret, connectionMode: 'websocket', enabled: false } } },
    omitResolved: true,
  })
  assert.equal(await verifyPausedWeComReceiver({
    configPath: noResolved.configPath, botId, callGateway: noResolved.callGateway,
  }), false)

  const unapplied = await createFixture(t, {
    config: { gateway: { port: 18789 },
      channels: { wecom: { botId, secret, connectionMode: 'websocket', enabled: false } } },
    appliedMatchesRevision: false,
  })
  assert.equal(await verifyPausedWeComReceiver({
    configPath: unapplied.configPath, botId, callGateway: unapplied.callGateway,
  }), false)
})

test('production writer pins the public Gateway RPC to the local config port', { skip: process.platform !== 'win32' }, async t => {
  const fixture = await createFixture(t)
  const appData = path.join(fixture.configPath, '..', 'openclaw-home')
  const entryPath = path.join(appData, 'npm', 'node_modules', 'openclaw')
  await mkdir(entryPath, { recursive: true })
  await writeFile(path.join(entryPath, 'openclaw.mjs'), '')
  const calls = []
  const callGatewayFromCli = async (method, options, params, extra) => {
    calls.push({ method, options, extra })
    return fixture.callGateway(method, params)
  }

  const writer = createLocalWeComCredentialsWriter({
    env: { APPDATA: appData, OPENCLAW_CONFIG_PATH: fixture.configPath },
    callGatewayFromCli,
  })
  assert.equal(typeof writer, 'function')
  await writer({ botId, secret })

  assert.deepEqual(calls.map(({ method }) => method), ['config.get', 'config.patch', 'config.get'])
  for (const { options, extra } of calls) {
    assert.equal(options.expectUrl, 'ws://127.0.0.1:18789')
    assert.equal(Object.hasOwn(options, 'url'), false)
    assert.equal(options.json, true)
    assert.deepEqual(extra.scopes, ['operator.admin'])
    assert.equal(extra.progress, false)
  }
  assert.equal(fixture.patchCallsReceived.length, 1)
})

test('local pause verifier uses the same scoped Gateway client and reads no credential values', {
  skip: process.platform !== 'win32',
}, async t => {
  const fixture = await createFixture(t, { config: {
    gateway: { port: 18789 },
    channels: { wecom: { botId, secret, enabled: false } },
  } })
  const appData = path.join(fixture.configPath, '..', 'openclaw-home')
  const entryPath = path.join(appData, 'npm', 'node_modules', 'openclaw')
  await mkdir(entryPath, { recursive: true })
  await writeFile(path.join(entryPath, 'openclaw.mjs'), '')
  const calls = []
  const callGatewayFromCli = async (method, options, params, extra) => {
    calls.push({ method, options, extra })
    return fixture.callGateway(method, params)
  }

  const verifyPaused = createLocalWeComPauseVerifier({
    env: { APPDATA: appData, OPENCLAW_CONFIG_PATH: fixture.configPath },
    callGatewayFromCli,
  })
  assert.equal(typeof verifyPaused, 'function')
  assert.equal(await verifyPaused({ botId }), true)
  assert.deepEqual(calls.map(({ method }) => method), ['config.get'])
  const [{ options, extra }] = calls
  assert.equal(options.expectUrl, 'ws://127.0.0.1:18789')
  assert.equal(Object.hasOwn(options, 'url'), false)
  assert.equal(options.json, true)
  assert.deepEqual(extra.scopes, ['operator.admin'])
  assert.equal(extra.progress, false)
})

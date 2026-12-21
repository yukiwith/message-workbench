import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { clearWeComBotCredentials } from '../scripts/wecom-revocation.mjs'

const botId = 'synthetic-wecom-bot'
const botSecret = 'synthetic-wecom-secret-never-output'
const cleanupFailureMessage = '企微 Bot 凭据未能安全清理。'

function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}

async function createFixture(t, {
  config = {
    gateway: { port: 18789 },
    channels: {
      wecom: {
        botId,
        secret: botSecret,
        enabled: true,
        connectionMode: 'websocket',
      },
      telegram: { enabled: false },
    },
    agents: { defaults: { model: 'synthetic-model' } },
  },
  rpcPath,
  appliedMatchesRevision = true,
  rejectPatch = false,
  losePatchReply = false,
} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'workbench-wecom-revocation-'))
  const configPath = path.join(directory, 'openclaw.json')
  let configText = JSON.stringify(config, null, 2)
  await writeFile(configPath, configText, { encoding: 'utf8', mode: 0o600 })
  t.after(async () => rm(directory, { recursive: true, force: true }))

  let authoredHash = hash(configText)
  let configRevisionHash = `resolved-${authoredHash}`
  let appliedConfigHash = appliedMatchesRevision ? configRevisionHash : 'resolved-stale-revision'
  let patchCalls = 0
  let getCalls = 0
  const patchCallsReceived = []

  const callGateway = async (method, params = {}) => {
    if (method === 'config.get') {
      getCalls++
      return {
        exists: true,
        path: rpcPath ?? configPath,
        valid: true,
        hash: authoredHash,
        configRevisionHash,
        appliedConfigHash,
      }
    }

    if (method !== 'config.patch') throw new Error('Unexpected RPC method.')
    patchCalls++
    patchCallsReceived.push(params)
    if (rejectPatch) throw new Error('Synthetic revision conflict.')
    if (params.baseHash !== authoredHash) throw new Error('Synthetic baseHash conflict.')

    const patch = JSON.parse(params.raw)
    assert.deepEqual(patch, {
      channels: {
        wecom: {
          botId: null,
          secret: null,
        },
      },
    })
    assert.equal(params.response, 'summary')

    const currentConfig = JSON.parse(await readFile(configPath, 'utf8'))
    if (currentConfig.channels?.wecom) {
      delete currentConfig.channels.wecom.botId
      delete currentConfig.channels.wecom.secret
    }
    configText = JSON.stringify(currentConfig, null, 2)
    await writeFile(configPath, configText, 'utf8')

    authoredHash = hash(configText)
    configRevisionHash = `resolved-${authoredHash}`
    if (appliedMatchesRevision) appliedConfigHash = configRevisionHash

    if (losePatchReply) throw new Error('Synthetic lost patch response.')
    return { changedPaths: ['channels.wecom.botId', 'channels.wecom.secret'] }
  }

  return {
    callGateway,
    configPath,
    directory,
    get patchCalls() { return patchCalls },
    get getCalls() { return getCalls },
    patchCallsReceived,
  }
}

async function assertSafeFailure(promise) {
  await assert.rejects(promise, error => {
    assert.equal(error.message, cleanupFailureMessage)
    assert.doesNotMatch(error.message, /synthetic-wecom-secret|synthetic-wecom-bot|openclaw\.json/u)
    return true
  })
}

test('revision-guarded patch deletes only the selected Bot fields and preserves unrelated config', async t => {
  const fixture = await createFixture(t)

  await clearWeComBotCredentials({ configPath: fixture.configPath, botId, callGateway: fixture.callGateway })

  const config = JSON.parse(await readFile(fixture.configPath, 'utf8'))
  assert.deepEqual(config.channels.wecom, { enabled: true, connectionMode: 'websocket' })
  assert.deepEqual(config.channels.telegram, { enabled: false })
  assert.deepEqual(config.gateway, { port: 18789 })
  assert.deepEqual(config.agents, { defaults: { model: 'synthetic-model' } })
  assert.equal(fixture.patchCalls, 1)
  assert.equal(fixture.getCalls, 2)
  assert.deepEqual(fixture.patchCallsReceived[0], {
    raw: JSON.stringify({ channels: { wecom: { botId: null, secret: null } } }),
    baseHash: hash(JSON.stringify({
      gateway: { port: 18789 },
      channels: {
        wecom: { botId, secret: botSecret, enabled: true, connectionMode: 'websocket' },
        telegram: { enabled: false },
      },
      agents: { defaults: { model: 'synthetic-model' } },
    }, null, 2)),
    response: 'summary',
  })
})

test('already absent Bot credentials are verified without another patch', async t => {
  const fixture = await createFixture(t, {
    config: { channels: { wecom: { enabled: true } }, gateway: { port: 18789 } },
  })

  await clearWeComBotCredentials({ configPath: fixture.configPath, botId, callGateway: fixture.callGateway })

  assert.equal(fixture.patchCalls, 0)
  assert.equal(fixture.getCalls, 1)
})

test('a lost patch response is safely reconciled on the next invocation', async t => {
  const fixture = await createFixture(t, { losePatchReply: true })

  await assertSafeFailure(clearWeComBotCredentials({
    configPath: fixture.configPath,
    botId,
    callGateway: fixture.callGateway,
  }))
  assert.equal(fixture.patchCalls, 1)

  const retryGateway = async (method, params) => {
    if (method === 'config.patch') throw new Error('A retry must not patch an already cleared target.')
    return fixture.callGateway(method, params)
  }
  await clearWeComBotCredentials({ configPath: fixture.configPath, botId, callGateway: retryGateway })

  assert.equal(fixture.patchCalls, 1)
  assert.equal(fixture.getCalls, 2)
})

test('wrong Bot IDs and configurations outside one local Bot are rejected before mutation', async t => {
  const wrongBot = await createFixture(t)
  await assertSafeFailure(clearWeComBotCredentials({
    configPath: wrongBot.configPath,
    botId: 'different-synthetic-bot',
    callGateway: wrongBot.callGateway,
  }))
  assert.equal(wrongBot.patchCalls, 0)

  const multiAccount = await createFixture(t, {
    config: {
      channels: {
        wecom: {
          accounts: { primary: { botId, secret: botSecret } },
        },
      },
    },
  })
  await assertSafeFailure(clearWeComBotCredentials({
    configPath: multiAccount.configPath,
    botId,
    callGateway: multiAccount.callGateway,
  }))
  assert.equal(multiAccount.patchCalls, 0)

  const remote = await createFixture(t, {
    config: { gateway: { mode: 'remote' }, channels: { wecom: { botId, secret: botSecret } } },
  })
  await assertSafeFailure(clearWeComBotCredentials({
    configPath: remote.configPath,
    botId,
    callGateway: remote.callGateway,
  }))
  assert.equal(remote.patchCalls, 0)
})

test('mismatched config paths and stale revision writes are rejected', async t => {
  const pathMismatch = await createFixture(t, { rpcPath: path.join(os.tmpdir(), 'other-openclaw.json') })
  await assertSafeFailure(clearWeComBotCredentials({
    configPath: pathMismatch.configPath,
    botId,
    callGateway: pathMismatch.callGateway,
  }))
  assert.equal(pathMismatch.patchCalls, 0)

  const revisionConflict = await createFixture(t, { rejectPatch: true })
  const original = await readFile(revisionConflict.configPath, 'utf8')
  await assertSafeFailure(clearWeComBotCredentials({
    configPath: revisionConflict.configPath,
    botId,
    callGateway: revisionConflict.callGateway,
  }))
  assert.equal(revisionConflict.patchCalls, 1)
  assert.equal(await readFile(revisionConflict.configPath, 'utf8'), original)
})

test('a saved but unapplied config revision is not reported as a completed cleanup', async t => {
  const fixture = await createFixture(t, { appliedMatchesRevision: false })

  await assertSafeFailure(clearWeComBotCredentials({
    configPath: fixture.configPath,
    botId,
    callGateway: fixture.callGateway,
  }))

  const config = JSON.parse(await readFile(fixture.configPath, 'utf8'))
  assert.equal(Object.hasOwn(config.channels.wecom, 'botId'), false)
  assert.equal(Object.hasOwn(config.channels.wecom, 'secret'), false)
  assert.equal(fixture.patchCalls, 1)
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { checkProviderOwnership } from '../scripts/live-provider-ownership.mjs'

const stoppedAccounts = { channelAccounts: {
  wecom: [{ running: false }],
  'openclaw-weixin': [{ accountId: 'other', running: true }, { accountId: 'bound', running: false }],
} }

function checkWith(readStatus, observations, signal = new AbortController().signal,
  verifyWeComPaused, checkWeChat = true, checkWeCom = () => true) {
  return checkProviderOwnership({ readStatus, wechatAccountId: 'bound', signal,
    retryDelayMs: 0, verifyWeComPaused, checkWeChat, checkWeCom,
    record: observation => observations.push(observation) })
}

test('ownership check recovers from a command timeout and an unreadable result', async () => {
  const observations = []
  let calls = 0
  const ownership = await checkWith(async () => {
    calls++
    if (calls === 1) throw Object.assign(new Error('command timed out'), { killed: true, signal: 'SIGTERM' })
    if (calls === 2) throw new SyntaxError('invalid RPC response')
    return stoppedAccounts
  }, observations)

  assert.equal(ownership, 'exclusive')
  assert.deepEqual(observations, [
    { action: 'provider_ownership_check_failed', attempt: 1, reason: 'command_timeout' },
    { action: 'provider_ownership_check_failed', attempt: 2, reason: 'invalid_json' },
    { action: 'provider_ownership_verified', attempt: 3 },
  ])
})

test('a positive ownership conflict is returned immediately even if the other channel is missing', async () => {
  for (const channelAccounts of [
    { wecom: [{ running: true }] },
    { 'openclaw-weixin': [{ accountId: 'bound', running: true }] },
  ]) {
    let calls = 0
    const observations = []
    const ownership = await checkWith(async () => {
      calls++
      return { channelAccounts }
    }, observations)

    assert.equal(ownership, 'conflict')
    assert.equal(calls, 1)
    assert.deepEqual(observations, [])
  }
})

test('missing account status stays unavailable after the bounded retries', async () => {
  const observations = []
  const ownership = await checkWith(async () => ({ channelAccounts: { wecom: [{ running: false }] } }), observations)

  assert.equal(ownership, 'unavailable')
  assert.deepEqual(observations.map(({ attempt, reason }) => [attempt, reason]), [
    [1, 'incomplete_status'], [2, 'incomplete_status'], [3, 'incomplete_status'],
  ])
})

test('an omitted WeCom row falls back only after complete status confirms the selected WeChat account is stopped', async () => {
  for (const companyRows of [undefined, []]) {
    const observations = []
    let verifications = 0
    const channelAccounts = { 'openclaw-weixin': [{ accountId: 'bound', running: false }] }
    if (companyRows !== undefined) channelAccounts.wecom = companyRows
    const ownership = await checkWith(async () => ({ partial: false, warnings: [],
      statusIssues: [{ channel: 'openclaw-weixin', kind: 'runtime' }], channelAccounts }),
      observations, undefined, async () => {
        verifications++
        return true
      })

    assert.equal(ownership, 'exclusive')
    assert.equal(verifications, 1)
    assert.deepEqual(observations, [])
  }
})

test('missing WeCom account stays unavailable when its configured paused Bot cannot be confirmed', async () => {
  const observations = []
  let verifications = 0
  const ownership = await checkWith(async () => ({ partial: false, warnings: [], channelAccounts: {
    'openclaw-weixin': [{ accountId: 'bound', running: false }],
  } }), observations, undefined, async () => {
    verifications++
    return false
  })

  assert.equal(ownership, 'unavailable')
  assert.equal(verifications, 3)
  assert.deepEqual(observations.map(({ attempt }) => attempt), [1, 2, 3])
})

test('a confirmed stopped WeCom row remains sufficient without configuration fallback', async () => {
  const observations = []
  let verifications = 0
  const ownership = await checkWith(async () => stoppedAccounts, observations, undefined, async () => {
    verifications++
    return false
  })

  assert.equal(ownership, 'exclusive')
  assert.equal(verifications, 0)

  const partialStatus = await checkWith(async () => ({ partial: true, warnings: ['irrelevant to an explicit stopped row'],
    channelAccounts: stoppedAccounts.channelAccounts }), [], undefined, async () => {
    verifications++
    return false
  })
  assert.equal(partialStatus, 'exclusive', '完整的显式停用条目保持原有判断')
  assert.equal(verifications, 0)
})

test('warnings, partial status, and unknown WeCom runtime do not trigger configuration fallback', async () => {
  for (const status of [
    { partial: true, channelAccounts: { 'openclaw-weixin': [{ accountId: 'bound', running: false }] } },
    { warnings: ['partial result'], channelAccounts: { 'openclaw-weixin': [{ accountId: 'bound', running: false }] } },
    { statusIssues: [{ channel: 'wecom' }], channelAccounts: {
      wecom: [{ running: 'unknown' }], 'openclaw-weixin': [{ accountId: 'bound', running: false }],
    } },
  ]) {
    let verifications = 0
    const observations = []
    const ownership = await checkWith(async () => status, observations, undefined, async () => {
      verifications++
      return true
    })

    assert.equal(ownership, 'unavailable')
    assert.equal(verifications, 0)
  }
})

test('a running WeCom account wins over partial warnings and never falls back', async () => {
  const observations = []
  let verifications = 0
  const ownership = await checkWith(async () => ({ partial: true, warnings: ['partial'], channelAccounts: {
    wecom: [{ running: true }],
    'openclaw-weixin': [{ accountId: 'bound', running: false }],
  } }), observations, undefined, async () => {
    verifications++
    return true
  })

  assert.equal(ownership, 'conflict')
  assert.equal(verifications, 0)
})

test('WeCom-only ownership ignores personal WeChat runtime and verifies the configured Bot is paused', async () => {
  const observations = []
  let verifications = 0
  const ownership = await checkWith(async () => ({ partial: false, warnings: [], channelAccounts: {
    wecom: [],
    'openclaw-weixin': [{ accountId: 'bound', running: true }],
  } }), observations, undefined, async () => {
    verifications++
    return true
  }, false)

  assert.equal(ownership, 'exclusive')
  assert.equal(verifications, 1)
  assert.deepEqual(observations, [])
})

test('WeCom-only ownership still stops immediately for a running WeCom account', async () => {
  const observations = []
  let verifications = 0
  let calls = 0
  const ownership = await checkWith(async () => {
    calls++
    return { partial: true, warnings: ['partial'], channelAccounts: {
      wecom: [{ running: true }],
      'openclaw-weixin': [{ accountId: 'bound', running: true }],
    } }
  }, observations, undefined, async () => {
    verifications++
    return true
  }, false)

  assert.equal(ownership, 'conflict')
  assert.equal(calls, 1)
  assert.equal(verifications, 0)
  assert.deepEqual(observations, [])
})

test('ownership check fails closed when no channel is selected', async () => {
  const observations = []
  const ownership = await checkWith(async () => ({ channelAccounts: {} }), observations,
    undefined, undefined, false, () => false)

  assert.equal(ownership, 'unavailable')
  assert.deepEqual(observations.map(({ attempt }) => attempt), [1, 2, 3])
})

test('releasing WeCom keeps the WeChat-only ownership check active', async () => {
  let checkWeCom = true
  const readStatus = async () => {
    checkWeCom = false
    return { channelAccounts: { 'openclaw-weixin': [{ accountId: 'bound', running: false }] } }
  }
  const options = { wechatAccountId: 'bound', signal: new AbortController().signal, record() {},
    checkWeCom: () => checkWeCom, retryDelayMs: 0 }
  assert.equal(await checkProviderOwnership({ ...options, readStatus }), 'exclusive')
  assert.equal(await checkProviderOwnership({ ...options, readStatus: async () => ({
    channelAccounts: { wecom: null, 'openclaw-weixin': [{ accountId: 'bound', running: true }] },
  }) }), 'conflict')
  assert.equal(await checkProviderOwnership({ ...options, readStatus: async () => ({
    channelAccounts: { wecom: null, 'openclaw-weixin': [{ accountId: 'bound', running: false }] },
  }) }), 'exclusive', 'personal-only check ignores WeCom fields')
})

test('an unregistered WeChat account may be absent only during revocation and with complete status', async () => {
  const options = { wechatAccountId: 'bound', signal: new AbortController().signal, record() {},
    checkWeCom: () => false, retryDelayMs: 0 }
  const absent = { channelAccounts: { 'openclaw-weixin': [{ accountId: 'other', running: true }] } }
  assert.equal(await checkProviderOwnership({ ...options, readStatus: async () => absent }), 'unavailable')
  assert.equal(await checkProviderOwnership({ ...options, allowMissingWeChat: true,
    readStatus: async () => absent }), 'exclusive')
  assert.equal(await checkProviderOwnership({ ...options, allowMissingWeChat: true,
    readStatus: async () => ({ ...absent, partial: true }) }), 'unavailable')
  assert.equal(await checkProviderOwnership({ ...options, allowMissingWeChat: true,
    readStatus: async () => ({ channelAccounts: { 'openclaw-weixin': [{ accountId: 'bound', running: true }] } }) }),
  'conflict')
})

test('stopping the bridge cancels the status retry', async () => {
  const controller = new AbortController()
  const observations = []
  await assert.rejects(checkWith(async () => {
    controller.abort()
    throw new Error('aborted command')
  }, observations, controller.signal), { name: 'AbortError' })
  assert.deepEqual(observations, [])
})

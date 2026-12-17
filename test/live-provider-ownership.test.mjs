import assert from 'node:assert/strict'
import test from 'node:test'
import { checkProviderOwnership } from '../scripts/live-provider-ownership.mjs'

const stoppedAccounts = { channelAccounts: {
  wecom: [{ running: false }],
  'openclaw-weixin': [{ accountId: 'other', running: true }, { accountId: 'bound', running: false }],
} }

function checkWith(readStatus, observations, signal = new AbortController().signal) {
  return checkProviderOwnership({ readStatus, wechatAccountId: 'bound', signal,
    retryDelayMs: 0, record: observation => observations.push(observation) })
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

test('stopping the bridge cancels the status retry', async () => {
  const controller = new AbortController()
  const observations = []
  await assert.rejects(checkWith(async () => {
    controller.abort()
    throw new Error('aborted command')
  }, observations, controller.signal), { name: 'AbortError' })
  assert.deepEqual(observations, [])
})

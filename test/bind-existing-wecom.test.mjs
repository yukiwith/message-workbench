import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const projectDirectory = path.resolve(import.meta.dirname, '..')
const scriptPath = path.join(projectDirectory, 'scripts', 'bind-existing-wecom.mjs')
const challenge = `私聊核验-${randomUUID()}`
const connectionId = 'test-connection'
const senderId = 'test-sender'
const botId = 'test-bot'
const callbackPrefix = '[default] [server -> plugin] cmd=aibot_msg_callback, reqId='
const authMessage = '[default] Authentication successful'

function makeLog(configPath, { challengeText = challenge, chatId = senderId, callbackCopies = 1 } = {}) {
  const configModifiedAt = statSync(configPath).mtimeMs
  const gatewayStartedAt = configModifiedAt - 30_000
  const authenticatedAt = configModifiedAt + 1_000
  const callbackAt = configModifiedAt + 2_000
  const body = {
    aibotid: botId,
    chattype: 'single',
    msgtype: 'text',
    msgid: randomUUID(),
    from: { userid: senderId },
    chatid: chatId,
    text: { content: challengeText },
  }
  const callback = {
    subsystem: 'channels/wecom',
    time: new Date(callbackAt).toISOString(),
    message: `${callbackPrefix}${randomUUID()}, body=${JSON.stringify(body)}`,
  }
  const log = {
    channel: 'wecom',
    lines: [
      {
        subsystem: 'channels/wecom',
        time: new Date(authenticatedAt).toISOString(),
        message: authMessage,
      },
      ...Array.from({ length: callbackCopies }, () => ({ ...callback })),
    ],
  }
  return { gatewayStartedAt: new Date(gatewayStartedAt).toISOString(), log }
}

function safeOutput(value) {
  return value.replaceAll(challenge, '[challenge]')
}

async function createFixture(t, { state = 'disabled' } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'workbench-wecom-verify-'))
  const configPath = path.join(directory, 'openclaw.json')
  await writeFile(configPath, JSON.stringify({
    channels: { wecom: { botId, enabled: true, connectionMode: 'websocket' } },
  }), 'utf8')
  const oldTime = new Date(Date.now() - 120_000)
  await utimes(configPath, oldTime, oldTime)
  const requests = []
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8')
      requests.push({ method: request.method, url: request.url, body: bodyText ? JSON.parse(bodyText) : null })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(request.method === 'GET'
        ? { status: state, authorizationVersion: 4 }
        : { status: 'disabled', authorizationVersion: 4 }))
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  const secret = randomBytes(32).toString('base64url')

  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })

  async function run(action, { gatewayRunning = '1', logOptions } = {}) {
    const { gatewayStartedAt, log } = makeLog(configPath, logOptions)
    const child = spawn(process.execPath, [scriptPath, action], {
      cwd: projectDirectory,
      env: {
        ...process.env,
        OPENCLAW_CONFIG_PATH: configPath,
        MESSAGE_WORKBENCH_PORT: String(port),
        WB_WECOM_GATEWAY_STARTED_AT: gatewayStartedAt,
        WB_WECOM_GATEWAY_RUNNING: gatewayRunning,
        WB_WECOM_VERIFY_CHALLENGE: challenge,
        WB_WECOM_BINDING_CONNECTION_ID: connectionId,
        WB_WECOM_GATEWAY_VERSION: 'test-gateway-version',
        WB_WECOM_PLUGIN_VERSION: 'test-plugin-version',
        WB_WECOM_BINDING_KEY_ID: 'test-key',
        WB_BRIDGE_WECOM_SECRET: secret,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const stdout = []
    const stderr = []
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.stdin.end(JSON.stringify(log))
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', resolve)
    })
    return {
      exitCode,
      stdout: safeOutput(Buffer.concat(stdout).toString('utf8')),
      stderr: safeOutput(Buffer.concat(stderr).toString('utf8')),
    }
  }

  return { requests, run }
}

test('直连核验只登记在线状态和一组无权限的私聊引用', async t => {
  const fixture = await createFixture(t)
  const result = await fixture.run('--verify-direct')

  assert.equal(result.exitCode, 0, `${result.stderr}${result.stdout}`)
  assert.doesNotMatch(result.stdout + result.stderr, /test-connection|test-sender|test-bot/u)
  assert.equal(fixture.requests.length, 2)
  assert.equal(fixture.requests[0].method, 'GET')
  assert.equal(fixture.requests[1].method, 'PUT')
  const report = fixture.requests[1].body
  assert.equal(report.observedState, 'online')
  assert.deepEqual(report.capabilities, {})
  assert.equal(report.conversations.length, 1)
  assert.equal(report.conversations[0].providerConversationId, senderId)
  assert.equal(report.conversations[0].type, 'direct')
  assert.equal(report.conversations[0].verifiedAt, report.senders[0].verifiedAt)
  assert.equal(report.senders.length, 1)
  assert.equal(report.senders[0].providerSenderId, senderId)
  assert.equal(Object.hasOwn(report.conversations[0], 'allowIntake'), false)
  assert.equal(Object.hasOwn(report.conversations[0], 'allowQuery'), false)
  assert.equal(Object.hasOwn(report.senders[0], 'memberUserId'), false)
  assert.equal(JSON.parse(result.stdout).currentStatus, 'disabled')
})

test('拒绝已启用连接且不会发送状态变更', async t => {
  const fixture = await createFixture(t, { state: 'enabled' })
  const result = await fixture.run('--verify-direct')

  assert.equal(result.exitCode, 1)
  assert.match(result.stderr, /不是已停用状态/u)
  assert.equal(fixture.requests.length, 1)
  assert.equal(fixture.requests[0].method, 'GET')
})

test('缺少 Gateway 运行核验标记时不访问桥接接口', async t => {
  const fixture = await createFixture(t)
  const result = await fixture.run('--verify-direct', { gatewayRunning: '0' })

  assert.equal(result.exitCode, 1)
  assert.match(result.stderr, /Gateway RPC 与企微插件/u)
  assert.equal(fixture.requests.length, 0)
})

test('要求唯一近期的挑战回调和相同的单聊会话与发送者', async t => {
  const duplicateFixture = await createFixture(t)
  const duplicate = await duplicateFixture.run('--verify-direct', {
    logOptions: { callbackCopies: 2 },
  })
  assert.equal(duplicate.exitCode, 1)
  assert.match(duplicate.stderr, /多条企微单聊回调/u)
  assert.equal(duplicateFixture.requests.length, 0)

  const mismatchFixture = await createFixture(t)
  const mismatch = await mismatchFixture.run('--verify-direct', {
    logOptions: { chatId: 'different-chat' },
  })
  assert.equal(mismatch.exitCode, 1)
  assert.match(mismatch.stderr, /未找到认证后/u)
  assert.equal(mismatchFixture.requests.length, 0)
})

test('保留原有 --check 与 --bind 行为', async t => {
  const checkFixture = await createFixture(t)
  const checked = await checkFixture.run('--check', { gatewayRunning: '0' })
  assert.equal(checked.exitCode, 0, `${checked.stderr}${checked.stdout}`)
  assert.equal(JSON.parse(checked.stdout).bindingEvidence, 'verified')
  assert.equal(checkFixture.requests.length, 0)

  const bindFixture = await createFixture(t)
  const bound = await bindFixture.run('--bind', { gatewayRunning: '0' })
  assert.equal(bound.exitCode, 0, `${bound.stderr}${bound.stdout}`)
  assert.equal(bindFixture.requests.length, 2)
  assert.equal(bindFixture.requests[0].method, 'GET')
  assert.equal(bindFixture.requests[1].body.observedState, 'bound')
  assert.equal(Object.hasOwn(bindFixture.requests[1].body, 'conversations'), false)
  assert.equal(Object.hasOwn(bindFixture.requests[1].body, 'senders'), false)
})

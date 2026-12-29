import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  clearWeChatAccount,
  isWeChatAccountRegistered,
  readWeChatRuntime,
} from '../scripts/live-wechat-account.mjs'

const accountId = 'fixture-bot-im-bot'
const rawAccountId = 'fixture-bot@im.bot'
const senderId = 'fixture-wechat-sender'
const savedAtMs = Date.now() + 60_000
const savedAt = new Date(savedAtMs).toISOString()

async function makeState(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'workbench-live-wechat-account-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'openclaw-weixin', 'accounts'), { recursive: true })
  await mkdir(path.join(root, 'credentials'), { recursive: true })
  return root
}

async function writeJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, JSON.stringify(value), 'utf8')
}

function accountData(overrides = {}) {
  return {
    token: 'synthetic-token',
    savedAt,
    baseUrl: 'https://ilinkai.weixin.qq.com',
    userId: senderId,
    ...overrides,
  }
}

function accountFile(root, id = accountId) {
  return path.join(root, 'openclaw-weixin', 'accounts', `${id}.json`)
}

function syncFile(root, id = accountId) {
  return path.join(root, 'openclaw-weixin', 'accounts', `${id}.sync.json`)
}

function contextFile(root, id = accountId) {
  return path.join(root, 'openclaw-weixin', 'accounts', `${id}.context-tokens.json`)
}

function allowFile(root, id = accountId) {
  return path.join(root, 'credentials', `openclaw-weixin-${id.toLowerCase()}-allowFrom.json`)
}

test('读取唯一规范账号、绑定证明和游标路径', async t => {
  const root = await makeState(t)
  const credentialFile = accountFile(root)
  await writeFile(path.join(root, 'openclaw-weixin', 'accounts.json'), `\uFEFF${JSON.stringify([accountId])}`, 'utf8')
  await writeJson(credentialFile, accountData())
  await writeJson(contextFile(root), { [senderId]: 'synthetic-context' })
  await writeJson(syncFile(root), { get_updates_buf: 'synthetic-cursor' })

  const runtime = readWeChatRuntime(root, { accountId })
  assert.equal(runtime.accountId, accountId)
  assert.equal(typeof runtime.account.token, 'string')
  assert.equal(runtime.account.userId, senderId)
  assert.equal(runtime.cursorPath, syncFile(root))
  assert.ok(Number.isSafeInteger(runtime.credentialUpdatedAt))
  assert.ok(runtime.credentialUpdatedAt >= Date.parse(savedAt))
  assert.ok(Number.isFinite(Date.parse(runtime.verifiedAt)))
  assert.equal(isWeChatAccountRegistered(root, accountId), true)
})

test('读取官方兼容的 raw ID 凭据、游标和上下文文件', async t => {
  const root = await makeState(t)
  await writeJson(path.join(root, 'openclaw-weixin', 'accounts.json'), [accountId])
  await writeJson(accountFile(root, rawAccountId), accountData())
  await writeJson(syncFile(root, rawAccountId), { get_updates_buf: 'legacy-cursor' })
  await writeJson(contextFile(root, rawAccountId), { [senderId]: 'legacy-context' })

  const runtime = readWeChatRuntime(root, { accountId })
  assert.equal(runtime.accountId, accountId)
  assert.equal(runtime.cursorPath, syncFile(root, rawAccountId))
  assert.ok(Number.isSafeInteger(runtime.credentialUpdatedAt))
  assert.ok(Number.isFinite(Date.parse(runtime.verifiedAt)))
})

test('拒绝多个扫码账号、与已登记账号不一致的扫码结果及非官方地址', async t => {
  const root = await makeState(t)
  await writeJson(path.join(root, 'openclaw-weixin', 'accounts.json'), [accountId, 'another-bot'])
  await writeJson(accountFile(root), accountData())
  assert.throws(() => readWeChatRuntime(root, { accountId }), /唯一且已扫码/u)

  await writeJson(path.join(root, 'openclaw-weixin', 'accounts.json'), [accountId])
  assert.throws(() => readWeChatRuntime(root, { accountId: 'different-bot' }), /不一致/u)
  await writeJson(accountFile(root), accountData({ baseUrl: 'https://example.invalid' }))
  assert.throws(() => readWeChatRuntime(root, { accountId }), /官方 iLink/u)
})

test('按目标清理账号本机文件和索引，同时保留其他账号及其他渠道', async t => {
  const root = await makeState(t)
  const otherAccount = 'other-bot-im-bot'
  const revokedAt = Date.now() + 60_000
  await writeJson(path.join(root, 'openclaw-weixin', 'accounts.json'), [accountId, otherAccount])
  await writeJson(accountFile(root), accountData({ savedAt: new Date(Date.now() - 60_000).toISOString() }))
  await writeJson(syncFile(root), { get_updates_buf: 'synthetic-cursor' })
  await writeJson(contextFile(root), { [senderId]: 'synthetic-context' })
  await writeJson(allowFile(root), { version: 1, allowFrom: [senderId] })
  await writeJson(accountFile(root, otherAccount), accountData({ userId: 'other-sender' }))
  await writeJson(syncFile(root, otherAccount), { get_updates_buf: 'other-cursor' })
  await writeJson(allowFile(root, otherAccount), { version: 1, allowFrom: ['other-sender'] })

  const otherChannel = path.join(root, 'credentials', 'openclaw-wecom-test-allowFrom.json')
  await writeJson(otherChannel, { version: 1, allowFrom: ['wecom-sender'] })
  const result = clearWeChatAccount(root, accountId, { revokedAt })

  assert.deepEqual(result, { cleared: true })
  assert.equal(isWeChatAccountRegistered(root, accountId), false)
  assert.deepEqual(JSON.parse(await readFile(path.join(root, 'openclaw-weixin', 'accounts.json'), 'utf8')), [otherAccount])
  await assert.rejects(readFile(accountFile(root)), { code: 'ENOENT' })
  await assert.rejects(readFile(syncFile(root)), { code: 'ENOENT' })
  await assert.rejects(readFile(contextFile(root)), { code: 'ENOENT' })
  await assert.rejects(readFile(allowFile(root)), { code: 'ENOENT' })
  assert.equal(JSON.parse(await readFile(accountFile(root, otherAccount), 'utf8')).userId, 'other-sender')
  assert.equal(JSON.parse(await readFile(syncFile(root, otherAccount), 'utf8')).get_updates_buf, 'other-cursor')
  assert.equal(JSON.parse(await readFile(allowFile(root, otherAccount), 'utf8')).allowFrom[0], 'other-sender')
  assert.equal(JSON.parse(await readFile(otherChannel, 'utf8')).allowFrom[0], 'wecom-sender')
  assert.deepEqual(clearWeChatAccount(root, accountId, { revokedAt }), { cleared: true })
})

test('发现撤回之后的新扫码凭据时不删文件或索引', async t => {
  const root = await makeState(t)
  const revokedAt = Date.now() + 10_000
  const newerSavedAt = new Date(revokedAt + 10_000).toISOString()
  await writeJson(path.join(root, 'openclaw-weixin', 'accounts.json'), [accountId])
  await writeJson(accountFile(root), accountData({ savedAt: newerSavedAt }))
  await writeJson(syncFile(root), { get_updates_buf: 'new-cursor' })
  await writeJson(contextFile(root), { [senderId]: 'new-context' })

  const result = clearWeChatAccount(root, accountId, { revokedAt })
  assert.deepEqual(result, { cleared: false, reason: 'new_credentials' })
  assert.equal(isWeChatAccountRegistered(root, accountId), true)
  assert.equal(JSON.parse(await readFile(syncFile(root), 'utf8')).get_updates_buf, 'new-cursor')
})

test('savedAt 缺失时用凭据文件 mtime 检查新扫码', async t => {
  const root = await makeState(t)
  await writeJson(path.join(root, 'openclaw-weixin', 'accounts.json'), [accountId])
  await writeJson(accountFile(root), accountData({ savedAt: undefined }))
  const revokedAt = Date.now() + 10_000
  const afterRevocation = new Date(revokedAt + 10_000)
  await utimes(accountFile(root), afterRevocation, afterRevocation)

  const result = clearWeChatAccount(root, accountId, { revokedAt })
  assert.deepEqual(result, { cleared: false, reason: 'new_credentials' })
  assert.equal(isWeChatAccountRegistered(root, accountId), true)
})

test('raw ID 兼容文件清理只移除对应账号', async t => {
  const root = await makeState(t)
  await writeJson(path.join(root, 'openclaw-weixin', 'accounts.json'), [accountId])
  await writeJson(accountFile(root, rawAccountId), accountData({ savedAt: new Date(Date.now() - 60_000).toISOString() }))
  await writeJson(syncFile(root, rawAccountId), { get_updates_buf: 'legacy-cursor' })
  await writeJson(contextFile(root, rawAccountId), { [senderId]: 'legacy-context' })
  await writeJson(allowFile(root), { version: 1, allowFrom: [senderId] })

  assert.deepEqual(clearWeChatAccount(root, accountId, { revokedAt: Date.now() + 60_000 }), { cleared: true })
  await assert.rejects(readFile(accountFile(root, rawAccountId)), { code: 'ENOENT' })
  await assert.rejects(readFile(syncFile(root, rawAccountId)), { code: 'ENOENT' })
  await assert.rejects(readFile(contextFile(root, rawAccountId)), { code: 'ENOENT' })
  await assert.rejects(readFile(allowFile(root)), { code: 'ENOENT' })
})

test('拒绝符号链接目标，外部文件保持不变', async t => {
  const root = await makeState(t)
  const outsideAccounts = path.join(root, 'outside-accounts')
  const accountDirectory = path.join(root, 'openclaw-weixin', 'accounts')
  await mkdir(outsideAccounts)
  await writeJson(path.join(outsideAccounts, `${accountId}.json`), accountData())
  await writeJson(path.join(root, 'openclaw-weixin', 'accounts.json'), [accountId])
  await rm(accountDirectory, { recursive: true, force: true })
  try {
    await symlink(outsideAccounts, accountDirectory, 'junction')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip('当前运行账户不支持创建文件符号链接。')
    throw error
  }

  assert.throws(() => readWeChatRuntime(root, { accountId }), { code: 'WECHAT_ACCOUNT_PATH_UNSAFE' })
  assert.throws(() => clearWeChatAccount(root, accountId, { revokedAt: Date.now() + 60_000 }),
    { code: 'WECHAT_ACCOUNT_PATH_UNSAFE' })
  assert.equal(JSON.parse(await readFile(path.join(outsideAccounts, `${accountId}.json`), 'utf8')).userId, senderId)
  assert.equal(isWeChatAccountRegistered(root, accountId), true)
})

test('拒绝目录穿越账号标识并拒绝坏索引', async t => {
  const root = await makeState(t)
  assert.throws(() => isWeChatAccountRegistered(root, '../outside'), { code: 'WECHAT_ACCOUNT_INVALID' })
  await writeFile(path.join(root, 'openclaw-weixin', 'accounts.json'), '{bad json', 'utf8')
  assert.throws(() => isWeChatAccountRegistered(root, accountId), { code: 'WECHAT_ACCOUNT_DATA_INVALID' })
})

test('同一 Windows 文件名的大小写变体不能绕过已绑定账号校验', async t => {
  const root = await makeState(t)
  await writeJson(path.join(root, 'openclaw-weixin', 'accounts.json'), [accountId.toUpperCase()])
  await writeJson(accountFile(root), accountData())
  assert.throws(() => clearWeChatAccount(root, accountId, { revokedAt: savedAtMs + 60_000 }),
    { code: 'WECHAT_ACCOUNT_INDEX_INVALID' })
  assert.ok(await readFile(accountFile(root)))
})

test('撤回清理 OpenClaw 指定的外置配对目录内的目标白名单', async t => {
  const root = await makeState(t)
  const customDirectory = await mkdtemp(path.join(os.tmpdir(), 'workbench-wechat-pairing-'))
  t.after(() => rm(customDirectory, { recursive: true, force: true }))
  const pairingFile = path.join(customDirectory, `openclaw-weixin-${accountId}-allowFrom.json`)
  const otherPairingFile = path.join(customDirectory, 'openclaw-weixin-other-allowFrom.json')
  await writeJson(path.join(root, 'openclaw-weixin', 'accounts.json'), [accountId])
  await writeJson(accountFile(root), accountData())
  await writeJson(pairingFile, { allowFrom: [senderId] })
  await writeJson(otherPairingFile, { allowFrom: ['other-sender'] })

  assert.deepEqual(clearWeChatAccount(root, accountId, {
    revokedAt: savedAtMs + 60_000, credentialsDirectory: customDirectory,
  }), { cleared: true })
  await assert.rejects(readFile(pairingFile), { code: 'ENOENT' })
  assert.ok(await readFile(otherPairingFile))
})

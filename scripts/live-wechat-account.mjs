import { randomBytes } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { isProviderId } from '../server/core/validation.mjs'

const accountIdPattern = /^[a-z0-9_-]{1,180}$/u
const maxJsonBytes = 1024 * 1024

function accountError(message, code = 'WECHAT_ACCOUNT_INVALID') {
  return Object.assign(new Error(message), { code })
}

function localDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) {
    throw accountError('OpenClaw 本机目录必须使用绝对路径。')
  }
  const directory = resolve(path)
  if (directory === parse(directory).root) throw accountError('OpenClaw 本机目录不能使用文件系统根目录。')
  return directory
}

function validateAccountId(accountId) {
  if (typeof accountId !== 'string' || !accountIdPattern.test(accountId)) {
    throw accountError('个人微信账号标识无效。')
  }
}

function statIfPresent(path) {
  try {
    return lstatSync(path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function regularFile(path) {
  for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
    const info = statIfPresent(parent)
    if (!info) return null
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw accountError('个人微信本机目录包含链接或非目录路径。', 'WECHAT_ACCOUNT_PATH_UNSAFE')
    }
  }
  const info = statIfPresent(path)
  if (info && (!info.isFile() || info.isSymbolicLink())) {
    throw accountError('个人微信本机文件类型无效。', 'WECHAT_ACCOUNT_PATH_UNSAFE')
  }
  return info
}

function sameFile(before, after) {
  return after && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.mtimeMs === after.mtimeMs
}

function readJson(path) {
  const before = regularFile(path)
  if (!before) return null
  if (before.size > maxJsonBytes) throw accountError('个人微信本机文件超过大小限制。', 'WECHAT_ACCOUNT_PATH_UNSAFE')

  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!sameFile(before, fstatSync(fd))) {
      throw accountError('个人微信本机文件在读取时发生变化。', 'WECHAT_ACCOUNT_PATH_UNSAFE')
    }
    const raw = readFileSync(fd, 'utf8')
    if (!sameFile(before, regularFile(path))) {
      throw accountError('个人微信本机文件在读取时发生变化。', 'WECHAT_ACCOUNT_PATH_UNSAFE')
    }
    try {
      return { raw, info: before, value: JSON.parse(raw.replace(/^\uFEFF/u, '')) }
    } catch {
      throw accountError('个人微信本机 JSON 文件格式无效。', 'WECHAT_ACCOUNT_DATA_INVALID')
    }
  } finally {
    closeSync(fd)
  }
}

function accountIndex(indexPath) {
  const file = readJson(indexPath)
  const ids = file ? file.value : []
  // OpenClaw indexes normalized lowercase IDs. Case variants can alias the same Windows file.
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !accountIdPattern.test(id))) {
    throw accountError('个人微信账号索引格式无效。', 'WECHAT_ACCOUNT_INDEX_INVALID')
  }
  return { ids, file }
}

function accountFiles(directory, accountId) {
  const ids = [accountId]
  if (accountId.endsWith('-im-bot')) ids.push(accountId.slice(0, -7) + '@im.bot')
  if (accountId.endsWith('-im-wechat')) ids.push(accountId.slice(0, -10) + '@im.wechat')
  return {
    credentials: ids.map(id => join(directory, id + '.json')),
    cursors: ids.map(id => join(directory, id + '.sync.json')),
    contexts: ids.map(id => join(directory, id + '.context-tokens.json')),
  }
}

function credentialUpdatedAt(credential) {
  const savedAt = typeof credential.value?.savedAt === 'string' ? Date.parse(credential.value.savedAt) : NaN
  return Math.max(Math.trunc(credential.info.mtimeMs), Number.isSafeInteger(savedAt) ? savedAt : 0)
}

function removeFile(path, expected) {
  const info = regularFile(path)
  if (!info) return
  if (expected && !sameFile(expected, info)) {
    throw accountError('个人微信本机文件在清理时发生变化。', 'WECHAT_ACCOUNT_PATH_UNSAFE')
  }
  try {
    unlinkSync(path)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function removeIndexEntry(indexPath, index, accountId) {
  if (!index.ids.includes(accountId)) return
  const temp = indexPath + '.' + process.pid + '-' + randomBytes(8).toString('hex') + '.tmp'
  let created = false
  try {
    const fd = openSync(temp, 'wx', 0o600)
    created = true
    try {
      writeFileSync(fd, JSON.stringify(index.ids.filter(id => id !== accountId), null, 2), 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    const current = accountIndex(indexPath).file
    if (!current || !sameFile(index.file.info, current.info) || index.file.raw !== current.raw) {
      throw accountError('个人微信账号索引在清理时发生变化。', 'WECHAT_ACCOUNT_INDEX_CONFLICT')
    }
    renameSync(temp, indexPath)
    created = false
  } finally {
    if (created) removeFile(temp)
  }
}

export function readWeChatRuntime(clawDir, target) {
  const directory = join(localDirectory(clawDir), 'openclaw-weixin')
  const { ids } = accountIndex(join(directory, 'accounts.json'))
  if (ids.length !== 1) throw accountError('当前需要唯一且已扫码的个人微信测试账号。')
  const [accountId] = ids
  if (!target || (target.accountId !== null && target.accountId !== accountId)) {
    throw accountError('个人微信账号与已登记连接不一致。')
  }

  const files = accountFiles(join(directory, 'accounts'), accountId)
  const credential = readJson(files.credentials[0]) ?? (files.credentials[1] ? readJson(files.credentials[1]) : null)
  const account = credential?.value
  if (!account || !isProviderId(account.userId) || typeof account.token !== 'string' || !account.token.trim()) {
    throw accountError('个人微信账号凭据或绑定本人标识无效。')
  }

  const origin = typeof account.baseUrl === 'string' ? URL.parse(account.baseUrl) : null
  if (!origin || origin.origin !== 'https://ilinkai.weixin.qq.com'
      || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') {
    throw accountError('个人微信账号服务地址不属于官方 iLink HTTPS 服务。')
  }

  let verifiedAt = null
  for (const path of files.contexts) {
    const context = readJson(path)
    if (!context?.value || typeof context.value !== 'object' || Array.isArray(context.value)) continue
    const proof = context.value[account.userId]
    if (typeof proof === 'string' && proof.trim()) {
      verifiedAt = new Date(context.info.mtimeMs).toISOString()
      break
    }
  }
  return {
    accountId, account, verifiedAt, credentialUpdatedAt: credentialUpdatedAt(credential),
    cursorPath: files.cursors.find(path => regularFile(path)) ?? files.cursors[0],
  }
}

export function isWeChatAccountRegistered(clawDir, accountId) {
  validateAccountId(accountId)
  return accountIndex(join(localDirectory(clawDir), 'openclaw-weixin', 'accounts.json')).ids.includes(accountId)
}

export function clearWeChatAccount(clawDir, accountId, { revokedAt, credentialsDirectory } = {}) {
  validateAccountId(accountId)
  if (!Number.isSafeInteger(revokedAt) || revokedAt <= 0) throw accountError('微信撤回时间无效。')

  const root = localDirectory(clawDir)
  const directory = join(root, 'openclaw-weixin')
  const indexPath = join(directory, 'accounts.json')
  const pairingDirectory = credentialsDirectory ? localDirectory(credentialsDirectory) : join(root, 'credentials')
  const allowFrom = join(pairingDirectory, 'openclaw-weixin-' + accountId + '-allowFrom.json')
  const index = accountIndex(indexPath)
  const files = accountFiles(join(directory, 'accounts'), accountId)
  if (files.credentials.some(path => {
    const credential = readJson(path)
    return credential && credentialUpdatedAt(credential) > revokedAt
  })) return { cleared: false, reason: 'new_credentials' }

  for (const path of [...files.cursors, ...files.contexts, allowFrom]) removeFile(path)
  for (const path of files.credentials) {
    const credential = readJson(path)
    if (!credential) continue
    if (credentialUpdatedAt(credential) > revokedAt) return { cleared: false, reason: 'new_credentials' }
    removeFile(path, credential.info)
  }

  if (files.credentials.some(path => regularFile(path))) return { cleared: false, reason: 'new_credentials' }
  removeIndexEntry(indexPath, index, accountId)
  return { cleared: true }
}

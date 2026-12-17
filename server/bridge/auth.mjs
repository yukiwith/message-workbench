import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ApiError } from '../access/problem.mjs'
import { StartupError } from '../local/directory.mjs'
import { inWriteTransaction } from '../storage/sqlite.mjs'

const keyIdPattern = /^[A-Za-z0-9_-]{1,64}$/u
const connectionIdPattern = /^[A-Za-z0-9_-]{1,64}$/u
const secretRefPattern = /^[A-Za-z_][A-Za-z0-9_]*$/u
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const signaturePattern = /^[0-9a-f]{64}$/u
const signatureWindowSeconds = 300

function invalidBridgeConfiguration() {
  return new StartupError('本机桥接配置无效，请检查 config/bridge.json 和受控环境变量。', 2)
}

function decodeSecret(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}=?$/u.test(value)) return null

  const secret = Buffer.from(value, 'base64url')
  if (secret.length !== 32) return null
  const canonical = secret.toString('base64url')
  if (value !== canonical && value !== `${canonical}=`) return null
  return secret
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function loadBridgeKeys(dataDirectory, env = process.env) {
  let source
  try {
    source = readFileSync(join(dataDirectory, 'config', 'bridge.json'), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return new Map()
    throw invalidBridgeConfiguration()
  }

  let configuration
  try {
    configuration = JSON.parse(source.charCodeAt(0) === 0xFEFF ? source.slice(1) : source)
  } catch {
    throw invalidBridgeConfiguration()
  }

  if (!isPlainObject(configuration)
      || Object.keys(configuration).some(name => name !== 'keys')
      || !Array.isArray(configuration.keys)) {
    throw invalidBridgeConfiguration()
  }

  const keys = new Map()
  for (const entry of configuration.keys) {
    if (!isPlainObject(entry)
        || Object.keys(entry).some(name => !['keyId', 'secretRef', 'connectionIds'].includes(name))
        || typeof entry.keyId !== 'string'
        || !keyIdPattern.test(entry.keyId)
        || keys.has(entry.keyId)
        || typeof entry.secretRef !== 'string'
        || !secretRefPattern.test(entry.secretRef)
        || !Array.isArray(entry.connectionIds)
        || entry.connectionIds.length === 0
        || entry.connectionIds.some(connectionId => typeof connectionId !== 'string'
          || !connectionIdPattern.test(connectionId))
        || new Set(entry.connectionIds).size !== entry.connectionIds.length) {
      throw invalidBridgeConfiguration()
    }

    const secret = decodeSecret(env[entry.secretRef])
    if (!secret || [...keys.values()].some(existing => existing.secret.equals(secret))) {
      throw invalidBridgeConfiguration()
    }
    keys.set(entry.keyId, {
      secret,
      connectionIds: new Set(entry.connectionIds),
    })
  }

  return keys
}

function authenticationFailure() {
  return new ApiError(401, 'BRIDGE_AUTH_FAILED', '桥接认证失败，请核对本机配置。')
}

function singleHeader(request, name) {
  const headers = request.raw?.rawHeaders ?? []
  const values = []
  for (let index = 0; index < headers.length; index += 2) {
    if (headers[index].toLowerCase() === name) values.push(headers[index + 1])
  }
  if (values.length !== 1) return null

  const value = request.headers[name]
  if (typeof value !== 'string' || value !== values[0]) return null
  return value
}

export function createBridgeAuthenticator(db, keys, { now = Date.now } = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function'
      || !(keys instanceof Map) || typeof now !== 'function') {
    throw new TypeError('桥接认证依赖项无效。')
  }

  const deleteExpiredNonces = db.prepare('DELETE FROM bridge_nonces WHERE expires_at < ?')
  const insertNonce = db.prepare(`
    INSERT INTO bridge_nonces (key_id, nonce, expires_at)
    VALUES (?, ?, ?)
    ON CONFLICT (key_id, nonce) DO NOTHING
  `)

  return function authenticate(request, rawBody = Buffer.alloc(0)) {
    if (!Buffer.isBuffer(rawBody)) throw authenticationFailure()

    const keyId = singleHeader(request, 'x-wb-key-id')
    const timestampText = singleHeader(request, 'x-wb-timestamp')
    const nonceHeader = singleHeader(request, 'x-wb-nonce')
    const signature = singleHeader(request, 'x-wb-signature')
    const requestTarget = request.raw?.url

    if (!keyId || !keyIdPattern.test(keyId)
        || !timestampText || !/^(0|[1-9][0-9]*)$/u.test(timestampText)
        || !nonceHeader || !uuidPattern.test(nonceHeader)
        || !signature || !signaturePattern.test(signature)
        || typeof requestTarget !== 'string'
        || !requestTarget.startsWith('/bridge/v1/')
        || requestTarget.includes('?')
        || requestTarget.includes('#')) {
      throw authenticationFailure()
    }

    const credential = keys.get(keyId)
    const timestamp = Number(timestampText)
    const nowMilliseconds = now()
    if (!credential || !Buffer.isBuffer(credential.secret) || credential.secret.length !== 32
        || !(credential.connectionIds instanceof Set)
        || !Number.isSafeInteger(timestamp)
        || !Number.isSafeInteger(nowMilliseconds)
        || timestamp > Number.MAX_SAFE_INTEGER - signatureWindowSeconds) {
      throw authenticationFailure()
    }

    const nowSeconds = Math.floor(nowMilliseconds / 1000)
    if (Math.abs(nowSeconds - timestamp) > signatureWindowSeconds) throw authenticationFailure()

    const bodyHash = createHash('sha256').update(rawBody).digest('hex')
    const signedText = [
      String(request.method).toUpperCase(),
      requestTarget,
      timestampText,
      nonceHeader,
      bodyHash,
    ].join('\n')
    const expected = createHmac('sha256', credential.secret).update(signedText, 'utf8').digest()
    const supplied = Buffer.from(signature, 'hex')
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw authenticationFailure()
    }

    inWriteTransaction(db, () => {
      deleteExpiredNonces.run(nowSeconds)
      const inserted = insertNonce.run(keyId, nonceHeader.toLowerCase(), timestamp + signatureWindowSeconds)
      if (inserted.changes !== 1) throw authenticationFailure()
    })
    return { keyId, connectionIds: credential.connectionIds }
  }
}

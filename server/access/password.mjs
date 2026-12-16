import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const deriveKey = promisify(scrypt)
const HASH_PREFIX = 'scrypt$v1$N=32768,r=8,p=1'
const SALT_BYTES = 16
const HASH_BYTES = 64
const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
const DUMMY_SALT = Buffer.alloc(SALT_BYTES)
const DUMMY_HASH = Buffer.alloc(HASH_BYTES)

export function normalizeUsername(value) {
  if (typeof value !== 'string' || value.includes('\0')) return null
  const username = value.trim()
  const length = [...username].length
  return length >= 3 && length <= 64 ? username : null
}

function decodePasswordHash(encoded) {
  if (typeof encoded !== 'string') return null

  const [prefix, saltText, hashText, extra] = encoded.startsWith(`${HASH_PREFIX}$`)
    ? [HASH_PREFIX, ...encoded.slice(HASH_PREFIX.length + 1).split('$')]
    : []
  if (prefix !== HASH_PREFIX || !saltText || !hashText || extra !== undefined) return null
  if (!/^[A-Za-z0-9_-]{22}$/u.test(saltText) || !/^[A-Za-z0-9_-]{86}$/u.test(hashText)) return null

  const salt = Buffer.from(saltText, 'base64url')
  const hash = Buffer.from(hashText, 'base64url')
  if (salt.length !== SALT_BYTES || hash.length !== HASH_BYTES
      || salt.toString('base64url') !== saltText || hash.toString('base64url') !== hashText) {
    return null
  }

  return { salt, hash }
}

export function isSupportedPasswordHash(encoded) {
  return Boolean(decodePasswordHash(encoded))
}

export function isValidPassword(password) {
  if (typeof password !== 'string') return false
  const length = [...password].length
  return length >= 1 && length <= 128
}

export function hashPassword(password) {
  if (typeof password !== 'string' || !isValidPassword(password)) {
    throw new TypeError('管理员口令须为 1 至 128 个字符。')
  }

  const salt = randomBytes(SALT_BYTES)
  const hash = scryptSync(password, salt, HASH_BYTES, SCRYPT_OPTIONS)
  return `${HASH_PREFIX}$${salt.toString('base64url')}$${hash.toString('base64url')}`
}

export async function verifyPassword(password, encodedHash) {
  const parsed = decodePasswordHash(encodedHash)
  const salt = parsed?.salt ?? DUMMY_SALT
  const expectedHash = parsed?.hash ?? DUMMY_HASH
  const candidate = typeof password === 'string' ? password : ''
  const derivedHash = await deriveKey(candidate, salt, HASH_BYTES, SCRYPT_OPTIONS)
  const matches = timingSafeEqual(derivedHash, expectedHash)
  return Boolean(parsed && isValidPassword(password) && matches)
}

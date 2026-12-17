import { ApiError } from '../access/problem.mjs'

export { normalizeIdempotencyKey as submissionKey } from '../access/store.mjs'

const datePattern = /^([0-9]{4})-(0[1-9]|1[0-2])-([0-2][0-9]|3[01])T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,3})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/iu

export function isProviderId(value) {
  return typeof value === 'string' && Boolean(value.trim()) && value.isWellFormed()
    && !value.includes('\0') && [...value].length <= 256
}

function invalidTimestamp(field) {
  return new ApiError(422, 'INVALID_INPUT', `${field} 须为包含时区的有效日期时间。`)
}

export function readTimestamp(value, field) {
  const parts = typeof value === 'string' ? datePattern.exec(value) : null
  if (!parts || parts[0] !== value) throw invalidTimestamp(field)

  const [, yearText, monthText, dayText] = parts
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const lastDay = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  const timestamp = Date.parse(value.toUpperCase())
  if (day < 1 || day > lastDay || !Number.isFinite(timestamp)) throw invalidTimestamp(field)
  const utcYear = new Date(timestamp).getUTCFullYear()
  if (utcYear < 0 || utcYear > 9999) throw invalidTimestamp(field)
  return timestamp
}

export function formatTimestamp(timestamp) {
  return timestamp == null ? null : new Date(timestamp).toISOString()
}

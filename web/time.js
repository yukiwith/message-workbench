export const workspaceTimeZones = [
  ['Asia/Shanghai', '中国标准时间'],
  ['Asia/Tokyo', '日本标准时间'],
  ['UTC', '协调世界时'],
]

import { utcFromCivilTime } from '../shared/time.mjs'

function datePartsAt(epoch, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  return Object.fromEntries(formatter.formatToParts(new Date(epoch))
    .filter(part => part.type !== 'literal')
    .map(part => [part.type, Number(part.value)]))
}

export function formatDateTimeLocal(value, timeZone) {
  if (!value) return ''
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  const parts = datePartsAt(date.getTime(), timeZone || 'Asia/Shanghai')
  const pad = number => String(number).padStart(2, '0')
  return `${String(parts.year).padStart(4, '0')}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`
}

export function dateTimeLocalToIso(value, timeZone) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/u.exec(value || '')
  if (!match) throw new Error('请填写有效的日期和时间。')
  const [, yearText, monthText, dayText, hourText, minuteText] = match
  const desired = {
    year: Number(yearText),
    month: Number(monthText),
    day: Number(dayText),
    hour: Number(hourText),
    minute: Number(minuteText),
  }
  const epoch = utcFromCivilTime(desired, timeZone || 'Asia/Shanghai')
  if (epoch === null) throw new Error('请核对该时间在当前工作区时区是否有效。')
  return new Date(epoch).toISOString()
}

export function formatDateTime(value, timeZone, { dateStyle = 'medium', timeStyle = 'short' } = {}) {
  if (!value) return '未提供'
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '时间无效'
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: timeZone || 'Asia/Shanghai',
    dateStyle,
    timeStyle,
  }).format(date)
}

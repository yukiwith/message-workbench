import { civilDateAt, utcFromCivilTime } from '../../shared/time.mjs'
import { readTimestamp } from './validation.mjs'

const relativeDates = [
  /今(?:天|日|晚|早|晨)|明(?:天|日|晚|早|晨)|后(?:天|日)|昨(?:天|日|晚|早)|前天/u,
  /(?:本|这|下|上)(?:周|星期|礼拜|个?月)|(?:周|星期|礼拜)[一二三四五六日天]/u,
  /(?:\d+|[一二两三四五六七八九十几]+)\s*(?:个?小时|分钟|天)\s*(?:前|后)/u,
  /\b(?:today|tomorrow|yesterday|tonight|next\s+(?:week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/iu,
]
const relativeOffset = new Map([
  ['前天', -2], ['昨天', -1], ['昨日', -1], ['yesterday', -1], ['今天', 0], ['今日', 0], ['today', 0],
  ['明天', 1], ['明日', 1], ['tomorrow', 1], ['后天', 2], ['后日', 2],
])
const rfc3339 = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})\b/giu
const fullDate = /(?<year>\d{4})(?:\s*年\s*|-)(?<month>\d{1,2})(?:\s*月\s*|-)(?<day>\d{1,2})(?:\s*日\s*|\s+|T)(?<hour>\d{1,2}):(?<minute>\d{2})(?::(?<second>\d{2}))?(?![\d:+-])/gu
const relativeClock = /(?<word>前天|昨天|昨日|今天|今日|明天|明日|后天|后日|\byesterday\b|\btoday\b|\btomorrow\b)\s*(?<hour>\d{1,2}):(?<minute>\d{2})(?::(?<second>\d{2}))?(?![\d:+-])/giu
const unparsedTimeZone = /\b(?:UTC|GMT|[ECMP][DS]T|CET|CEST|JST|KST|[AP]M)\b|\b[A-Z]+\/[A-Z_]+\b|(?:北京|上海|东京|纽约|伦敦)(?:时间|时区)/iu
const uncertainTime = /或|待定|可能|大概|\b(?:or|maybe)\b/iu
const clockTime = /\d{1,2}:\d{2}/u

function hasRelativeDate(text) {
  return relativeDates.some(pattern => pattern.test(text))
}

export function missingRelativeDateAnchor(text, occurredAt) {
  return occurredAt == null && hasRelativeDate(text)
}

// A date is confirmed only if its evidence supports one unambiguous instant.
export function evidenceTimestamp(quote, { occurredAt, timeZone, verifiedStart = null }) {
  if (uncertainTime.test(quote)) return null
  const explicit = [...quote.matchAll(rfc3339)]
  if (explicit.length === 1) {
    const other = quote.replaceAll(rfc3339, '')
    if (clockTime.test(other) || hasRelativeDate(other) || unparsedTimeZone.test(other)) return null
    try {
      return readTimestamp(explicit[0][0], '证据时间')
    } catch {
      return null
    }
  }
  if (explicit.length > 1) return null
  if (unparsedTimeZone.test(quote)) return null

  const full = [...quote.matchAll(fullDate)]
  const relative = [...quote.matchAll(relativeClock)]
  if (full.length + relative.length > 1) return null
  if (full.length === 1 || relative.length === 1) {
    const match = full[0] ?? relative[0]
    const other = quote.slice(0, match.index) + quote.slice(match.index + match[0].length)
    if (clockTime.test(other) || hasRelativeDate(other)) return null
    const { word, hour, minute, second = '0', ...dateParts } = match.groups
    if (word && occurredAt == null) return null
    const date = word
      ? civilDateAt(occurredAt, timeZone, relativeOffset.get(word.toLowerCase()))
      : { year: Number(dateParts.year), month: Number(dateParts.month), day: Number(dateParts.day) }
    return utcFromCivilTime({ ...date, hour: Number(hour), minute: Number(minute), second: Number(second) }, timeZone)
  }

  if (verifiedStart !== null) {
    const duration = /^(?:预计|约|持续|时长\s*)?\s*(半小时|(\d{1,3})\s*分钟)\s*$/u.exec(quote)
    if (duration) return verifiedStart + (duration[2] === undefined ? 30 : Number(duration[2])) * 60_000
    const endClock = /^(?:至|到|[-–—])\s*(次日|翌日)?\s*(\d{1,2}):(\d{2})$/u.exec(quote)
    if (endClock) {
      const date = civilDateAt(verifiedStart, timeZone, endClock[1] ? 1 : 0)
      return utcFromCivilTime({ ...date, hour: Number(endClock[2]), minute: Number(endClock[3]) }, timeZone)
    }
  }
  return null
}

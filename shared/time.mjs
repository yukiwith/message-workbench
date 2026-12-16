const hourMs = 60 * 60 * 1000
const dayMs = 24 * hourMs

function wallClock(timeZone) {
  const formatter = new Intl.DateTimeFormat('en-CA-u-ca-iso8601-nu-latn', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
    minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  })
  return timestamp => Object.fromEntries(formatter.formatToParts(timestamp)
    .filter(part => part.type !== 'literal')
    .map(part => [part.type, Number(part.value)]))
}

function asUtc({ year, month, day, hour = 0, minute = 0, second = 0 }) {
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, 0)
  return date.getTime()
}

export function civilDateAt(timestamp, timeZone, daysLater = 0) {
  const { year, month, day } = wallClock(timeZone)(timestamp)
  const date = new Date(asUtc({ year, month, day: day + daysLater }))
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }
}

export function utcFromCivilTime(parts, timeZone) {
  const desired = asUtc(parts)
  const date = new Date(desired)
  if (date.getUTCFullYear() !== parts.year || date.getUTCMonth() + 1 !== parts.month || date.getUTCDate() !== parts.day
      || date.getUTCHours() !== parts.hour || date.getUTCMinutes() !== parts.minute
      || date.getUTCSeconds() !== (parts.second ?? 0)) return null

  const localAt = wallClock(timeZone)
  const offsets = new Set([-dayMs, 0, dayMs].map(delta => {
    const sample = desired + delta
    return asUtc(localAt(sample)) - sample
  }))
  const matches = [...offsets].map(offset => desired - offset)
    .filter(timestamp => asUtc(localAt(timestamp)) === desired)
  return matches.length === 1 ? matches[0] : null
}

export function localDayRange(timestamp, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-CA-u-ca-iso8601-nu-latn', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  })
  function dateKey(value) {
    const parts = Object.fromEntries(formatter.formatToParts(value).map(part => [part.type, part.value]))
    return `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`
  }
  const today = dateKey(timestamp)

  function firstMatch(low, high, matches) {
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2)
      if (matches(dateKey(middle))) high = middle
      else low = middle
    }
    return high
  }

  const start = firstMatch(timestamp - 3 * dayMs, timestamp, date => date >= today)
  const end = firstMatch(timestamp, timestamp + 3 * dayMs, date => date > today)
  return [start, end]
}

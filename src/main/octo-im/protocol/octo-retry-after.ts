// Derived from Octo Channel Gateway 7aff1de, Apache-2.0. See resources/licenses/octo-channel-gateway.
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const imfFixdate =
  /^(?<weekday>Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?<day>\d{2}) (?<month>[A-Z][a-z]{2}) (?<year>\d{4}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) GMT$/
const rfc850Date =
  /^(?<weekday>Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?<day>\d{2})-(?<month>[A-Z][a-z]{2})-(?<year>\d{2}) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) GMT$/
const asctimeDate =
  /^(?<weekday>Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?<month>[A-Z][a-z]{2}) (?<day>\d{2}| \d) (?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2}) (?<year>\d{4})$/

export function parseRetryAfterMs(
  raw: string | null | undefined,
  nowMs = Date.now()
): number | undefined {
  if (raw == null || /[^\t\x20-\x7e]/.test(raw)) {
    return undefined
  }
  const value = raw.trim()
  if (!value) {
    return undefined
  }
  if (/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) {
    const seconds = Number(value)
    if (!Number.isFinite(seconds)) {
      return undefined
    }
    return Math.round(seconds * 1000)
  }

  const fields = (imfFixdate.exec(value) ?? rfc850Date.exec(value) ?? asctimeDate.exec(value))
    ?.groups
  if (!fields) {
    return undefined
  }
  let year = Number(fields.year)
  const month = months.indexOf(fields.month)
  const day = Number(fields.day)
  const hour = Number(fields.hour)
  const minute = Number(fields.minute)
  const second = Number(fields.second)
  if (month === -1 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) {
    return undefined
  }

  const date = new Date(0)
  const leapSecondMs = second === 60 ? 1000 : 0
  if (fields.year.length === 2) {
    const limit = new Date(nowMs)
    limit.setUTCFullYear(limit.getUTCFullYear() + 50)
    year += Math.floor(limit.getUTCFullYear() / 100) * 100
    date.setUTCFullYear(year, month, day)
    date.setUTCHours(hour, minute, Math.min(second, 59), 0)
    if (date.getTime() + leapSecondMs > limit.getTime()) {
      year -= 100
    }
  }
  date.setUTCFullYear(year, month, day)
  date.setUTCHours(hour, minute, Math.min(second, 59), 0)
  if (
    year < 1900 ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    weekdays[date.getUTCDay()] !== fields.weekday.slice(0, 3)
  ) {
    return undefined
  }
  return Math.max(0, date.getTime() + leapSecondMs - nowMs)
}

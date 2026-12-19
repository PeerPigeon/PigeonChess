/**
 * When something happened, said relative to now ("just now", "5 minutes ago", "3 days ago"), and in full
 * (weekday, date and time) for a title on hover. In the reader's language (Intl).
 */
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
]

export function timeAgo(at: number, now: number = Date.now(), locale?: string): string {
  const seconds = Math.round((now - at) / 1000)
  if (seconds < 60) return seconds > -60 ? 'just now' : new Date(at).toLocaleString(locale)
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'always' })
  for (const [unit, size] of UNITS) {
    if (seconds >= size) return rtf.format(-Math.floor(seconds / size), unit)
  }
  return 'just now'
}

export function fullTime(at: number, locale?: string): string {
  return new Date(at).toLocaleString(locale, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

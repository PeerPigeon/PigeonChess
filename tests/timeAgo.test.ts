import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fullTime, timeAgo } from '../src/utils/timeAgo.ts'

const now = Date.UTC(2026, 11, 18, 23, 0, 0)
const ago = (s: number) => timeAgo(now - s * 1000, now, 'en-US')

test('relative times: just now, minutes, hours, days, weeks, months, years', () => {
  assert.equal(ago(5), 'just now')
  assert.equal(ago(59), 'just now')
  assert.equal(ago(60), '1 minute ago')
  assert.equal(ago(5 * 60), '5 minutes ago')
  assert.equal(ago(3 * 3600 + 10), '3 hours ago')
  assert.equal(ago(24 * 3600), '1 day ago')
  assert.equal(ago(3 * 24 * 3600 + 600), '3 days ago')
  assert.equal(ago(15 * 24 * 3600), '2 weeks ago')
  assert.equal(ago(70 * 24 * 3600), '2 months ago')
  assert.equal(ago(800 * 24 * 3600), '2 years ago')
})

test('a time a little ahead (another device\'s clock) is just now, not "in 10 seconds"', () => {
  assert.equal(timeAgo(now + 10_000, now, 'en-US'), 'just now')
})

test('the full time for hover has the date and the time', () => {
  const s = fullTime(Date.UTC(2026, 11, 15, 17, 23), 'en-US')
  assert.match(s, /Dec/)
  assert.match(s, /2026/)
  assert.match(s, /:23/)
})

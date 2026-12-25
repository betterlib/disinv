import type { InviteEventRecord } from './records'

export type ActivityEntry = {
  /** Calendar date such as `"2026-12-25"`. For weeks, the date of the Monday. */
  readonly date: string
  /** Members who joined, including those who joined again and those who are fake. */
  readonly joins: number
  /** How many of `joins` are fake by now. */
  readonly fake: number
  /** Members who left on these days, no matter when they had joined. */
  readonly leaves: number
}

export type ActivityOptions = {
  readonly interval: 'day' | 'week'
  /** Inclusive, epoch milliseconds. Default: the first event. */
  readonly since?: number
  /** Exclusive, epoch milliseconds. Default: now. */
  readonly until?: number
  /** IANA time zone in which days begin, for example `"Asia/Tokyo"`. Default: `"UTC"`. */
  readonly timeZone?: string
  /** Only members who were certainly invited by this user. */
  readonly inviterId?: string
  /** Only members who certainly used an invite with this campaign label. */
  readonly label?: string
}

const DAY = 86_400_000
// Offsets from UTC only change at multiples of 15 minutes, so all times in between share a date.
const DATE_CACHE_MS = 15 * 60_000

const createDateReader = (timeZone: string) => {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const cache = new Map<number, string>()

  return (time: number) => {
    const key = Math.floor(time / DATE_CACHE_MS)
    const known = cache.get(key)
    if (known) return known
    const parts = Object.fromEntries(
      format.formatToParts(time).map(({ type, value }) => [type, value]),
    )
    const date = `${parts.year}-${parts.month}-${parts.day}`
    cache.set(key, date)
    return date
  }
}

const addDays = (date: string, days: number) =>
  new Date(Date.parse(date) + days * DAY).toISOString().slice(0, 10)

const toMonday = (date: string) => addDays(date, -((new Date(date).getUTCDay() + 6) % 7))

/** Joins and leaves per day or week, oldest first. Days without any are included. */
export const deriveActivity = (
  records: Iterable<InviteEventRecord>,
  { countBots, now }: { readonly countBots: boolean; readonly now: number },
  {
    interval,
    since = Number.NEGATIVE_INFINITY,
    until = Number.POSITIVE_INFINITY,
    timeZone = 'UTC',
    inviterId,
    label,
  }: ActivityOptions,
): readonly ActivityEntry[] => {
  const joinsById = new Map<string, { readonly createdAt: number; readonly included: boolean }>()
  const fakeIds = new Set<string>()
  const isFiltered = inviterId !== undefined || label !== undefined
  let joinIds: string[] = []
  let leaveTimes: number[] = []

  for (const record of records) {
    switch (record.type) {
      case 'join': {
        const included =
          (countBots || !record.bot) &&
          (inviterId === undefined || record.inviterId === inviterId) &&
          (label === undefined || record.label === label)
        joinsById.set(record.id, { createdAt: record.createdAt, included })
        if (included) joinIds.push(record.id)
        if (record.classification === 'fake') fakeIds.add(record.id)
        break
      }
      case 'reclassify':
        if (record.classification === 'fake') fakeIds.add(record.joinId)
        else fakeIds.delete(record.joinId)
        break
      case 'leave': {
        const join = record.joinId === null ? undefined : joinsById.get(record.joinId)
        if (join?.included ?? !isFiltered) leaveTimes.push(record.createdAt)
        break
      }
      case 'reset':
        if (record.userId === null || record.userId === inviterId) {
          joinIds = []
          leaveTimes = []
        }
        break
      case 'credit':
      case 'bonus':
      case 'label':
      case 'milestone':
        break
      default:
        record satisfies never
    }
  }

  const isInPeriod = (time: number) => time >= since && time < until
  const joins = joinIds
    .map((id) => ({ time: joinsById.get(id)?.createdAt ?? 0, fake: fakeIds.has(id) }))
    .filter(({ time }) => isInPeriod(time))
  const leaves = leaveTimes.filter(isInPeriod)

  const readDate = createDateReader(timeZone)
  const dateOf = (time: number) => (interval === 'week' ? toMonday(readDate(time)) : readDate(time))

  const first = Number.isFinite(since)
    ? since
    : [...joins.map(({ time }) => time), ...leaves].reduce(
        (earliest, time) => Math.min(earliest, time),
        Number.POSITIVE_INFINITY,
      )
  const last = Math.min(until - 1, now)
  if (first > last) return []

  const days = interval === 'week' ? 7 : 1
  const lastDate = dateOf(last)
  const entries = new Map<string, { joins: number; fake: number; leaves: number }>()
  for (let date = dateOf(first); date <= lastDate; date = addDays(date, days)) {
    entries.set(date, { joins: 0, fake: 0, leaves: 0 })
  }
  for (const { time, fake } of joins) {
    const entry = entries.get(dateOf(time))
    if (!entry) continue
    entry.joins += 1
    if (fake) entry.fake += 1
  }
  for (const time of leaves) {
    const entry = entries.get(dateOf(time))
    if (entry) entry.leaves += 1
  }
  return Array.from(entries, ([date, counts]) => ({ date, ...counts }))
}

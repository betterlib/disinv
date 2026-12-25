import { expect, it } from 'vitest'
import { type ActivityOptions, deriveActivity } from './activity'
import type { InviteEventRecord, JoinRecord } from './records'

const NOW = Date.UTC(2026, 11, 25, 12)
const at = (iso: string) => Date.parse(iso)

const join = (userId: string, iso: string, rest: Partial<JoinRecord> = {}): JoinRecord => ({
  id: `join-${userId}`,
  guildId: '1',
  createdAt: at(iso),
  type: 'join',
  userId,
  bot: false,
  attribution: 'normal',
  inviterId: 'A',
  inviteCode: 'a',
  label: null,
  classification: 'regular',
  candidates: [],
  batchId: null,
  ...rest,
})
const leave = (userId: string, iso: string, joinId: string | null = `join-${userId}`) =>
  ({
    id: `leave-${userId}`,
    guildId: '1',
    createdAt: at(iso),
    type: 'leave',
    userId,
    joinId,
  }) as const

const derive = (
  records: readonly InviteEventRecord[],
  options: Partial<ActivityOptions> = {},
  countBots = false,
) =>
  deriveActivity(records, { countBots, now: NOW }, { interval: 'day', ...options }).map(
    ({ date, joins, fake, leaves }) => `${date} ${joins} ${fake} ${leaves}`,
  )

it('counts days from the first event until now, including empty ones', () => {
  const records: InviteEventRecord[] = [
    join('1', '2026-12-23T00:00:00Z'),
    join('2', '2026-12-23T23:59:59.999Z'),
    { ...leave('2', '2026-12-25T01:00:00Z') },
    {
      ...leave('2', '2026-12-25T01:00:00Z'),
      id: 'f',
      type: 'reclassify',
      joinId: 'join-2',
      classification: 'fake',
    },
    join('bot', '2026-12-25T02:00:00Z', { bot: true }),
  ]
  expect(derive(records)).toEqual(['2026-12-23 2 1 0', '2026-12-24 0 0 0', '2026-12-25 0 0 1'])
  expect(derive(records, {}, true).at(-1)).toBe('2026-12-25 1 0 1')
  expect(derive([])).toEqual([])
})

it('starts weeks on Monday', () => {
  // 2026-12-20 is a Sunday.
  const records = [join('1', '2026-12-20T10:00:00Z'), join('2', '2026-12-21T10:00:00Z')]
  expect(derive(records, { interval: 'week' })).toEqual(['2026-12-14 1 0 0', '2026-12-21 1 0 0'])
})

it('begins days in the given time zone, also when clocks change', () => {
  // 15:00 UTC is midnight in Tokyo.
  const tokyo = [join('1', '2026-12-24T14:59:00Z'), join('2', '2026-12-24T15:00:00Z')]
  expect(derive(tokyo, { timeZone: 'Asia/Tokyo' })).toEqual([
    '2026-12-24 1 0 0',
    '2026-12-25 1 0 0',
  ])

  // New York turns its clocks back on 2026-11-01, which therefore ends at 05:00 UTC instead of 04:00.
  const newYork = [
    join('1', '2026-11-01T03:59:00Z'),
    join('2', '2026-11-01T04:00:00Z'),
    join('3', '2026-11-02T04:59:00Z'),
    join('4', '2026-11-02T05:00:00Z'),
  ]
  const until = at('2026-11-03T05:00:00Z')
  expect(derive(newYork, { timeZone: 'America/New_York', until })).toEqual([
    '2026-10-31 1 0 0',
    '2026-11-01 2 0 0',
    '2026-11-02 1 0 0',
  ])
  expect(() => derive(tokyo, { timeZone: 'Asia/Nowhere' })).toThrow(RangeError)
})

it('includes since, excludes until and does not go into the future', () => {
  const [since, until] = [at('2026-12-22T00:00:00Z'), at('2026-12-24T00:00:00Z')]
  const records = [
    join('1', '2026-12-21T23:59:59Z'),
    join('2', '2026-12-22T00:00:00Z'),
    join('3', '2026-12-24T00:00:00Z'),
  ]
  expect(derive(records, { since, until })).toEqual(['2026-12-22 1 0 0', '2026-12-23 0 0 0'])
  expect(derive(records, { since: at('2026-12-25T00:00:00Z'), until: NOW * 2 })).toEqual([
    '2026-12-25 0 0 0',
  ])
  expect(derive(records, { since: until, until: since })).toEqual([])
})

it('filters joins and their leaves by label and inviter', () => {
  const records = [
    join('1', '2026-12-25T01:00:00Z', { label: 'spring' }),
    join('2', '2026-12-25T01:00:00Z', { inviterId: 'B' }),
    leave('1', '2026-12-25T02:00:00Z'),
    leave('2', '2026-12-25T02:00:00Z'),
    leave('unknown', '2026-12-25T02:00:00Z', null),
  ]
  expect(derive(records)).toEqual(['2026-12-25 2 0 3'])
  expect(derive(records, { label: 'spring' })).toEqual(['2026-12-25 1 0 1'])
  expect(derive(records, { inviterId: 'B' })).toEqual(['2026-12-25 1 0 1'])
})

it('starts again after a reset that concerns the query', () => {
  const reset = (userId: string | null): InviteEventRecord => ({
    id: 'reset',
    guildId: '1',
    createdAt: at('2026-12-25T02:00:00Z'),
    type: 'reset',
    userId,
  })
  const [before, after] = [join('1', '2026-12-25T01:00:00Z'), join('2', '2026-12-25T03:00:00Z')]
  expect(derive([before, reset(null), after])).toEqual(['2026-12-25 1 0 0'])
  expect(derive([before, reset('A'), after])).toEqual(['2026-12-25 2 0 0'])
  expect(derive([before, reset('A'), after], { inviterId: 'A' })).toEqual(['2026-12-25 1 0 0'])
})

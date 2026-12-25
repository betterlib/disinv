import { describe, expect, it } from 'vitest'
import type { Attribution } from './attribution'
import { createJoinRecords, type JoiningMember } from './join-records'
import type { InviteEventRecord, JoinRecord } from './records'
import {
  type CountingRules,
  deriveCodeStats,
  deriveLabelStats,
  deriveLeaderboard,
  deriveStats,
} from './stats'

const RULES: CountingRules = { countBots: false, countSelfInvites: false, countRejoins: false }
const ALL = { countBots: true, countSelfInvites: true, countRejoins: true }
const ZERO = { regular: 0, left: 0, fake: 0, bonus: 0, unresolved: 0, total: 0 }

const base = (id: string, createdAt: number) => ({ id, guildId: 'g', createdAt })

const join = (userId: string, createdAt: number, rest: Partial<JoinRecord> = {}): JoinRecord => ({
  ...base(`join-${userId}-${createdAt}`, createdAt),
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
const leave = ({ id: joinId, userId }: JoinRecord, createdAt: number): InviteEventRecord => ({
  ...base(`leave-${joinId}`, createdAt),
  type: 'leave',
  userId,
  joinId,
})
const markFake = ({ id: joinId, userId }: JoinRecord, createdAt: number): InviteEventRecord => ({
  ...base(`fake-${joinId}`, createdAt),
  type: 'reclassify',
  userId,
  joinId,
  classification: 'fake',
})
const bonus = (userId: string, amount: number, createdAt: number): InviteEventRecord => ({
  ...base(`bonus-${userId}-${createdAt}`, createdAt),
  type: 'bonus',
  userId,
  amount,
})
const reset = (userId: string | null, createdAt: number): InviteEventRecord => ({
  ...base(`reset-${createdAt}`, createdAt),
  type: 'reset',
  userId,
})

const statsOfA = (records: readonly InviteEventRecord[], rules = RULES) =>
  deriveStats(records, 'A', rules)

describe('classification', () => {
  it('counts each join in exactly one category', () => {
    const [left, shortStay] = [join('2', 2), join('3', 3)]
    const records = [
      join('1', 1),
      left,
      shortStay,
      join('4', 4, { classification: 'fake' }),
      leave(left, 5),
      leave(shortStay, 6),
      markFake(shortStay, 6),
      bonus('A', 10, 7),
      bonus('A', -3, 8),
    ]
    expect(statsOfA(records)).toEqual({
      regular: 1,
      left: 1,
      fake: 2,
      bonus: 7,
      unresolved: 0,
      total: 8,
    })
  })

  it('returns zeros for someone who invited nobody', () => {
    expect(deriveStats([join('1', 1)], 'B', RULES)).toEqual(ZERO)
  })

  it.each([
    ['bots', 'countBots', join('1', 1, { bot: true })],
    ['self invites', 'countSelfInvites', join('A', 1)],
  ] as const)('counts %s only when enabled', (_, rule, record) => {
    expect(statsOfA([record], { ...ALL, [rule]: false })).toEqual(ZERO)
    expect(statsOfA([record], ALL).regular).toBe(1)
  })
})

describe('rejoins', () => {
  const first = join('1', 1)
  const records = [first, leave(first, 2), join('1', 3, { inviterId: 'B' })]

  it('credits only the first inviter by default', () => {
    expect(statsOfA(records)).toEqual({ ...ZERO, left: 1 })
    expect(deriveStats(records, 'B', RULES)).toEqual(ZERO)
  })

  it('credits the second inviter with countRejoins', () => {
    expect(deriveStats(records, 'B', ALL).regular).toBe(1)
  })

  it('treats the first join as left even when the leave was missed', () => {
    expect(statsOfA([first, join('1', 3)], ALL)).toMatchObject({ regular: 1, left: 1 })
  })
})

describe('reset', () => {
  it('ignores earlier joins and their later leaves', () => {
    const before = join('1', 1)
    const records = [before, bonus('A', 5, 2), reset('A', 3), leave(before, 4), join('2', 5)]
    expect(statsOfA(records)).toEqual({ ...ZERO, regular: 1, total: 1 })
  })

  it('keeps other inviters unless the whole guild is reset', () => {
    const records = [join('1', 1, { inviterId: 'B' }), reset('A', 2)]
    expect(deriveStats(records, 'B', RULES).regular).toBe(1)
    expect(deriveStats([...records, reset(null, 3)], 'B', RULES)).toEqual(ZERO)
  })

  it('counts a member again who rejoins after a guild reset', () => {
    expect(statsOfA([join('1', 1), reset(null, 2), join('1', 3)]).regular).toBe(1)
  })
})

describe('ambiguous batches', () => {
  const candidate = (code: string, inviterId: string) =>
    ({ source: 'invite', code, inviterId, label: null }) as const
  const candidates = [candidate('a', 'A'), candidate('b', 'B')]
  const member = (userId: string, rest: Partial<JoiningMember> = {}): JoiningMember => ({
    userId,
    bot: false,
    joinedAt: 1,
    classification: 'regular',
    ...rest,
  })

  const batch = (
    members: readonly JoiningMember[],
    amounts: readonly [number, number],
    inviterId: string | null = null,
  ) => {
    let nextId = 0
    const attribution: Attribution = {
      type: 'ambiguous',
      inviterId,
      code: null,
      label: null,
      candidates,
    }
    const credits = candidates.map((each, index) => ({
      scope: inviterId === null ? ('inviter' as const) : ('code' as const),
      candidate: each,
      amount: amounts[index] ?? 0,
    }))
    return createJoinRecords(
      members,
      { attribution, credits },
      { guildId: 'g', now: 1, createId: () => `batch-${nextId++}` },
    )
  }
  const joinsOf = (records: readonly InviteEventRecord[]) =>
    records.filter((record) => record.type === 'join')

  it('credits every inviter while all members are in good standing', () => {
    const records = batch([member('1'), member('2')], [1, 1])
    expect(statsOfA(records)).toEqual({ ...ZERO, regular: 1, total: 1 })
    expect(deriveStats(records, 'B', RULES).regular).toBe(1)
  })

  it('keeps only the uses that are certain once a member leaves', () => {
    const records = batch([member('1'), member('2'), member('3')], [2, 1])
    const [first] = joinsOf(records)
    if (!first) throw new Error('The batch has no join')
    const afterLeave = [...records, leave(first, 2)]
    expect(statsOfA(afterLeave)).toMatchObject({ regular: 1, unresolved: 1, total: 1 })
    expect(deriveStats(afterLeave, 'B', RULES)).toMatchObject({ regular: 0, unresolved: 1 })
  })

  it('does not secure uses that may belong to fake members', () => {
    const records = batch([member('1', { classification: 'fake' }), member('2')], [1, 1])
    expect(statsOfA(records)).toMatchObject({ regular: 0, unresolved: 1 })
  })

  it('does not count a known inviter twice, but still credits each code', () => {
    const records = batch([member('1'), member('2')], [1, 1], 'A')
    expect(statsOfA(records).regular).toBe(2)
    const codes = deriveCodeStats(records, RULES)
    expect([codes.get('a')?.regular, codes.get('b')?.regular]).toEqual([1, 1])
  })
})

describe('filters', () => {
  const records = [
    join('1', 10, { label: 'spring' }),
    join('2', 20, { inviteCode: 'b' }),
    bonus('A', 5, 20),
  ]

  it('includes since and excludes until', () => {
    const between = (since: number, until: number) =>
      deriveStats(records, 'A', RULES, { since, until }).total
    expect([between(10, 20), between(11, 20), between(20, 21)]).toEqual([1, 0, 6])
  })

  it('leaves out bonuses when filtering by label', () => {
    expect(deriveStats(records, 'A', RULES, { label: 'spring' }).total).toBe(1)
  })

  it('groups by code and by label', () => {
    expect([...deriveCodeStats(records, RULES).keys()]).toEqual(['a', 'b'])
    expect(deriveLabelStats(records, RULES).get('spring')?.regular).toBe(1)
  })
})

describe('leaderboard', () => {
  it('orders by total, then by who got there first, then by user ID', () => {
    const records = [
      bonus('300', 1, 5),
      bonus('1000', 2, 9),
      bonus('5000', 2, 4),
      bonus('999', 2, 9),
    ]
    const order = deriveLeaderboard(records, RULES).map(({ userId }) => userId)
    expect(order).toEqual(['5000', '999', '1000', '300'])
  })
})

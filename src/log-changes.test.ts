import { describe, expect, it } from 'vitest'
import { mergeRecords } from './merge-records'
import { ownsGuild } from './owns-guild'
import type { CreditRecord, InviteEventRecord, JoinRecord } from './records'
import { removeUser } from './remove-user'
import { dropExpired } from './retention'
import { deriveCodeStats, deriveStats } from './stats'

const RULES = { countBots: false, countSelfInvites: false, countRejoins: false }
const base = (id: string, createdAt: number) => ({ id, guildId: '1', createdAt })
const join = (userId: string, createdAt: number, rest: Partial<JoinRecord> = {}): JoinRecord => ({
  ...base(`join-${userId}`, createdAt),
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
const batched = (userId: string, createdAt: number) =>
  join(userId, createdAt, {
    attribution: 'ambiguous',
    inviterId: null,
    inviteCode: null,
    batchId: 'batch',
    candidates: [
      { source: 'invite', code: 'a', inviterId: 'A', label: null },
      { source: 'invite', code: 'b', inviterId: 'B', label: null },
    ],
  })
const credit = (inviterId: string, amount: number, createdAt: number): CreditRecord => ({
  ...base(`credit-${inviterId}`, createdAt),
  type: 'credit',
  batchId: 'batch',
  scope: 'inviter',
  inviterId,
  inviteCode: inviterId.toLowerCase(),
  label: null,
  amount,
})
const leave = (userId: string, createdAt: number): InviteEventRecord => ({
  ...base(`leave-${userId}`, createdAt),
  type: 'leave',
  userId,
  joinId: `join-${userId}`,
})
const milestone = (userId: string, createdAt: number): InviteEventRecord => ({
  ...base(`milestone-${userId}-${createdAt}`, createdAt),
  type: 'milestone',
  userId,
  amount: 10,
})
const reset = (userId: string | null, createdAt: number): InviteEventRecord => ({
  ...base(`reset-${createdAt}`, createdAt),
  type: 'reset',
  userId,
})
const label = (id: string, value: string | null, createdAt: number): InviteEventRecord => ({
  ...base(id, createdAt),
  type: 'label',
  inviteCode: 'a',
  label: value,
})
const idsOf = (records: readonly InviteEventRecord[]) => records.map(({ id }) => id)

describe('dropExpired', () => {
  it('drops what is older than the cutoff and keeps what is exactly as old', () => {
    expect(idsOf(dropExpired([join('1', 99), join('2', 100), leave('1', 101)], 100))).toEqual([
      'join-2',
      'leave-1',
    ])
  })

  it('keeps the current label and announced milestones, but not outdated ones', () => {
    const records = [
      label('old label', 'x', 1),
      label('current label', 'y', 2),
      milestone('A', 3),
      milestone('B', 4),
      reset('A', 5),
      milestone('A', 6),
    ]
    expect(idsOf(dropExpired(records, 100))).toEqual([
      'current label',
      'milestone-B-4',
      'milestone-A-6',
    ])
  })

  it('keeps an ambiguous batch together until all of it has expired', () => {
    const records = [batched('1', 98), batched('2', 99), credit('A', 1, 100), credit('B', 1, 100)]
    expect(dropExpired(records, 100)).toEqual(records)
    expect(dropExpired(records, 101)).toEqual([])
  })
})

describe('removeUser', () => {
  it('leaves no trace of the user and keeps the other members', () => {
    const records = [
      join('user', 1),
      join('other', 2, { inviterId: 'user' }),
      {
        ...batched('third', 3),
        candidates: [{ source: 'invite', code: 'a', inviterId: 'user', label: null }],
      } as const,
      { ...credit('user', 1, 3), inviteCode: 'a' },
      leave('user', 4),
      {
        ...base('fake', 4),
        type: 'reclassify',
        userId: 'user',
        joinId: 'x',
        classification: 'fake',
      },
      { ...base('bonus', 5), type: 'bonus', userId: 'user', amount: 5 },
      milestone('user', 6),
      reset('user', 7),
      reset(null, 8),
      label('label', 'x', 9),
    ] satisfies InviteEventRecord[]
    const remaining = removeUser(records, 'user')
    const contents = remaining.map(({ id: _, ...record }) => record)
    expect(JSON.stringify(contents)).not.toContain('"user"')
    expect(idsOf(remaining)).toEqual([
      'join-other',
      'join-third',
      'credit-user',
      'reset-8',
      'label',
    ])
  })

  it('never makes an uncertain use of a batch certain', () => {
    const left = [
      batched('1', 1),
      batched('2', 1),
      credit('A', 1, 2),
      credit('B', 1, 2),
      leave('1', 3),
    ]
    const statsOf = (records: readonly InviteEventRecord[]) =>
      ['A', 'B'].map((userId) => deriveStats(records, userId, RULES).regular)
    expect(statsOf(left)).toEqual([0, 0])
    expect(statsOf(removeUser(left, '1'))).toEqual([0, 0])

    const three = [
      batched('1', 1),
      batched('2', 1),
      batched('3', 1),
      credit('A', 2, 2),
      credit('B', 1, 2),
    ]
    expect(statsOf(removeUser(three, '1'))).toEqual([1, 0])
  })

  it('no longer counts the user for the inviter or the code', () => {
    const records = removeUser([join('1', 1), join('2', 2)], '1')
    expect(deriveStats(records, 'A', RULES).regular).toBe(1)
    expect(deriveCodeStats(records, RULES).get('a')?.regular).toBe(1)
  })
})

describe('mergeRecords', () => {
  it('sorts new records in by time and keeps the order of each side', () => {
    const existing = [join('1', 10), join('2', 30), join('3', 20)]
    const added = [reset(null, 5), join('4', 10), join('5', 25), join('6', 40)]
    expect(idsOf(mergeRecords(existing, added))).toEqual([
      'reset-5',
      'join-1',
      'join-4',
      'join-5',
      'join-2',
      'join-3',
      'join-6',
    ])
  })
})

describe('ownsGuild', () => {
  // Shard 1 of 3, because (2^22 * 4) >> 22 = 4 and 4 % 3 = 1.
  const guildId = String(4n << 22n)

  it.each([
    [{ shards: [1], shardCount: 3 }, true],
    [{ shards: [0, 2], shardCount: 3 }, false],
    [{ shards: [0], shardCount: 1 }, true],
    [{ shards: 'auto', shardCount: 1 }, true],
    [{}, true],
  ])('%j: %s', (options, expected) => {
    expect(ownsGuild({ options: { intents: [], ...options } }, guildId)).toBe(expected)
  })
})

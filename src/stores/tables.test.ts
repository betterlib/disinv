import { describe, expect, it } from 'vitest'
import type { InviteEventRecord, JoinRecord } from '../records'
import { deriveLeaderboard, deriveMembers } from '../stats'
import { formatMembersTable, formatStatsTable, parseMembersTable, parseStatsTable } from './csv'

const RULES = { countBots: false, countSelfInvites: false, countRejoins: false }
const JOINED = Date.UTC(2026, 11, 25, 9)

const join = (userId: string, rest: Partial<JoinRecord> = {}): JoinRecord => ({
  id: `join-${userId}`,
  guildId: '1',
  createdAt: JOINED,
  type: 'join',
  userId,
  bot: false,
  attribution: 'normal',
  inviterId: '10',
  inviteCode: 'a',
  label: null,
  classification: 'regular',
  candidates: [],
  batchId: null,
  ...rest,
})

const EVENTS: InviteEventRecord[] = [
  join('20', { label: '=1+1' }),
  join('21', { label: '\'=quoted, "x"', classification: 'fake' }),
  join('22', { attribution: 'unknown', inviterId: null, inviteCode: null }),
  {
    id: 'l',
    guildId: '1',
    createdAt: JOINED + 1000,
    type: 'leave',
    userId: '20',
    joinId: 'join-20',
  },
]

describe('members table', () => {
  it('has one readable row per member', () => {
    expect(formatMembersTable({ events: EVENTS })).toBe(
      `guildId,userId,joinedAt,leftAt,status,inviterId,inviteCode,label,attribution,bot
1,20,2026-12-25T09:00:00.000Z,2026-12-25T09:00:01.000Z,left,10,a,'=1+1,normal,false
1,21,2026-12-25T09:00:00.000Z,,fake,10,a,"''=quoted, ""x""",normal,false
1,22,2026-12-25T09:00:00.000Z,,regular,,,,unknown,false
`,
    )
  })

  it.each(['csv', 'tsv'] as const)('survives a round trip as %s', (dialect) => {
    const { events } = parseMembersTable(formatMembersTable({ events: EVENTS }, { dialect }), {
      dialect,
    })
    const withoutIds = (records: readonly InviteEventRecord[]) =>
      deriveMembers(records).map(({ record: { id: _, ...record }, ...rest }) => ({
        ...record,
        ...rest,
      }))
    expect(withoutIds(events)).toEqual(withoutIds(EVENTS))
  })

  it('accepts reordered and missing columns, any row order and Excel line breaks', () => {
    const text =
      '\uFEFFuserId,guildId,inviterId,joinedAt\r\n21,1,10,2026-12-26T09:00:00Z\r\n20,1,,2026-12-25T18:00:00+09:00\r\n,,,\r\n'
    expect(parseMembersTable(text).events).toMatchObject([
      { userId: '20', createdAt: JOINED, attribution: 'unknown', inviterId: null },
      { userId: '21', attribution: 'normal', inviterId: '10' },
    ])
    expect(parseMembersTable(text)).toEqual(parseMembersTable(text))
  })

  it.each([
    ['userId,joinedAt\n', /line 1: the column guildId is missing/],
    ['guildId,userId,joinedAt,extra\n', /line 1: unknown column extra/],
    ['guildId,userId,joinedAt,userId\n', /line 1: a column appears twice/],
    [
      'guildId,userId,joinedAt\n1,1.23457E+17,2026-12-25T09:00:00Z\n',
      /line 2: userId is not a Discord ID/,
    ],
    ['guildId,userId,joinedAt\n1,20,12/25/2026\n', /line 2: joinedAt must be a time/],
    ['guildId,userId,joinedAt,status\n1,20,2026-12-25T09:00:00Z,gone\n', /line 2: status/],
    ['guildId,userId,joinedAt\n1,20\n', /line 2: expected 3 columns, found 2/],
    ['guildId,userId,joinedAt\n1,20,"2026', /never closed/],
  ])('explains what is wrong with %j', (text, message) => {
    expect(() => parseMembersTable(text)).toThrow(message)
  })
})

describe('stats table', () => {
  it('formats a leaderboard and turns totals back into bonuses', () => {
    const entries = deriveLeaderboard(EVENTS, RULES)
    const text = formatStatsTable('1', entries)
    expect(text).toBe('guildId,userId,total,regular,left,fake,bonus,unresolved\n1,10,0,0,1,1,0,0\n')

    const { events } = parseStatsTable('guildId,userId,total\n1,10,-7\n2,10,30\n')
    expect(events).toMatchObject([
      { guildId: '1', type: 'bonus', userId: '10', amount: -7 },
      { guildId: '2', type: 'bonus', userId: '10', amount: 30 },
    ])
    expect(new Set(events.map(({ id }) => id)).size).toBe(2)
    expect(() => parseStatsTable('guildId,userId,total\n1,10,1.5\n')).toThrow(/line 2: total/)
  })
})

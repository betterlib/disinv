import type { Attribution } from './attribution'
import type {
  BonusRecord,
  CreditRecord,
  InviteEventRecord,
  JoinClassification,
  JoinRecord,
} from './records'

/**
 * Invite counts. A join counts in exactly one of `regular`, `left`, `fake` and `unresolved`.
 */
export type InviteStats = {
  /** Members who are still in the guild and are not fake. */
  readonly regular: number
  /** Members who left and are not fake. */
  readonly left: number
  /** Members whose account was too young or who left too soon. */
  readonly fake: number
  /** Sum of manual adjustments. May be negative. */
  readonly bonus: number
  /**
   * Uses from ambiguous joins that may belong to a member who left, is fake or is not counted.
   * They are not part of `total`.
   */
  readonly unresolved: number
  /** `regular + bonus`. */
  readonly total: number
}

export type LeaderboardEntry = InviteStats & { readonly userId: string }

/** Which joins count. */
export type CountingRules = {
  readonly countBots: boolean
  readonly countSelfInvites: boolean
  /** When `false`, only the first join of a member counts. */
  readonly countRejoins: boolean
}

export type StatsFilter = {
  /** Inclusive, epoch milliseconds. Compared with the time of the join or bonus. */
  readonly since?: number
  /** Exclusive, epoch milliseconds. */
  readonly until?: number
  /** Only joins with this campaign label. Leaves out bonuses, which have no label. */
  readonly label?: string
}

type JoinState = {
  readonly record: JoinRecord
  readonly order: number
  readonly rejoin: boolean
  classification: JoinClassification
  left: boolean
  /** `null` while the member is in the guild, or when the leave was missed. */
  leftAt: number | null
}

type Ordered<Item> = { readonly record: Item; readonly order: number }

type Tally = {
  regular: number
  left: number
  fake: number
  bonus: number
  unresolved: number
  lastGainAt: number
}

/** Replays the event log of one guild. Records must be in the order in which they were appended. */
const replay = (records: Iterable<InviteEventRecord>) => {
  const joins = new Map<string, JoinState>()
  const latestJoinByUser = new Map<string, JoinState>()
  const credits: Ordered<CreditRecord>[] = []
  const bonuses: Ordered<BonusRecord>[] = []
  const resetOrderByUser = new Map<string, number>()
  let guildResetOrder = -1

  for (const [order, record] of [...records].entries()) {
    switch (record.type) {
      case 'join': {
        const previous = latestJoinByUser.get(record.userId)
        // A second join proves that the member left, even if the leave was missed.
        if (previous) previous.left = true
        const { classification } = record
        const rejoin = previous !== undefined && previous.order > guildResetOrder
        const state = { record, order, rejoin, classification, left: false, leftAt: null }
        joins.set(record.id, state)
        latestJoinByUser.set(record.userId, state)
        break
      }
      case 'leave': {
        const join = record.joinId === null ? undefined : joins.get(record.joinId)
        if (!join) break
        join.left = true
        join.leftAt = record.createdAt
        break
      }
      case 'reclassify': {
        const join = joins.get(record.joinId)
        if (join) join.classification = record.classification
        break
      }
      case 'credit':
        credits.push({ record, order })
        break
      case 'bonus':
        bonuses.push({ record, order })
        break
      case 'reset':
        if (record.userId === null) guildResetOrder = order
        else resetOrderByUser.set(record.userId, order)
        break
      case 'label':
      case 'milestone':
        break
      default:
        record satisfies never
    }
  }

  const isReset = (order: number, inviterId: string | null) =>
    order < guildResetOrder ||
    (inviterId !== null && order < (resetOrderByUser.get(inviterId) ?? -1))

  return { joins: [...joins.values()], credits, bonuses, isReset }
}

const isCounted = ({ record, rejoin }: JoinState, rules: CountingRules) => {
  if (record.bot && !rules.countBots) return false
  if (rejoin && !rules.countRejoins) return false
  const selfInvite =
    record.inviterId === record.userId ||
    record.candidates.some(({ inviterId }) => inviterId === record.userId)
  return !selfInvite || rules.countSelfInvites
}

const groupBy = <Item>(items: Iterable<Item>, keyOf: (item: Item) => string | null) => {
  const groups = new Map<string, Item[]>()
  for (const item of items) {
    const key = keyOf(item)
    if (key === null) continue
    const group = groups.get(key)
    if (group) group.push(item)
    else groups.set(key, [item])
  }
  return groups
}

const createTally = (): Tally => ({
  regular: 0,
  left: 0,
  fake: 0,
  bonus: 0,
  unresolved: 0,
  lastGainAt: 0,
})

const toStats = ({ regular, left, fake, bonus, unresolved }: Tally): InviteStats => ({
  regular,
  left,
  fake,
  bonus,
  unresolved,
  total: regular + bonus,
})

type Attributed = Pick<JoinRecord, 'inviterId' | 'inviteCode' | 'label'>

const tallyBy = (
  records: Iterable<InviteEventRecord>,
  rules: CountingRules,
  filter: StatsFilter,
  {
    keyOf,
    creditScopes,
  }: {
    readonly keyOf: (source: Attributed) => string | null
    readonly creditScopes: readonly CreditRecord['scope'][]
  },
) => {
  const { joins, credits, bonuses, isReset } = replay(records)
  const tallies = new Map<string, Tally>()
  const tallyOf = (key: string) => {
    const existing = tallies.get(key)
    if (existing) return existing
    const created = createTally()
    tallies.set(key, created)
    return created
  }

  const isInPeriod = (createdAt: number) =>
    createdAt >= (filter.since ?? Number.NEGATIVE_INFINITY) &&
    createdAt < (filter.until ?? Number.POSITIVE_INFINITY)
  const isIncluded = ({ record, order }: Ordered<JoinRecord | CreditRecord>) =>
    isInPeriod(record.createdAt) &&
    !isReset(order, record.inviterId) &&
    (filter.label === undefined || record.label === filter.label)

  for (const join of joins) {
    const key = keyOf(join.record)
    if (key === null || !isIncluded(join) || !isCounted(join, rules)) continue
    const tally = tallyOf(key)
    const status = statusOf(join)
    tally[status] += 1
    if (status === 'regular') {
      tally.lastGainAt = Math.max(tally.lastGainAt, join.record.createdAt)
    }
  }

  const joinsByBatch = groupBy(joins, ({ record }) => record.batchId)
  const includedCredits = credits.filter(
    (credit) => creditScopes.includes(credit.record.scope) && isIncluded(credit),
  )
  for (const [batchId, batchCredits] of groupBy(includedCredits, ({ record }) => record.batchId)) {
    const doubtful = (joinsByBatch.get(batchId) ?? []).filter(
      (join) => join.left || join.classification === 'fake' || !isCounted(join, rules),
    ).length

    for (const [key, group] of groupBy(batchCredits, ({ record }) => keyOf(record))) {
      const uses = group.reduce((total, { record }) => total + record.amount, 0)
      // Every doubtful member could be one of these uses, so only the rest is certain.
      const secured = Math.max(0, uses - doubtful)
      const tally = tallyOf(key)
      tally.regular += secured
      tally.unresolved += uses - secured
      if (secured > 0) {
        const createdAt = Math.max(...group.map(({ record }) => record.createdAt))
        tally.lastGainAt = Math.max(tally.lastGainAt, createdAt)
      }
    }
  }

  return { tallies, tallyOf, isInPeriod, bonuses, isReset }
}

const tallyInviters = (
  records: Iterable<InviteEventRecord>,
  rules: CountingRules,
  filter: StatsFilter,
) => {
  const { tallies, tallyOf, isInPeriod, bonuses, isReset } = tallyBy(records, rules, filter, {
    keyOf: ({ inviterId }) => inviterId,
    creditScopes: ['inviter'],
  })
  if (filter.label !== undefined) return tallies

  for (const { record, order } of bonuses) {
    if (!isInPeriod(record.createdAt) || isReset(order, record.userId)) continue
    const tally = tallyOf(record.userId)
    tally.bonus += record.amount
    if (record.amount > 0) tally.lastGainAt = Math.max(tally.lastGainAt, record.createdAt)
  }
  return tallies
}

export const EMPTY_STATS = toStats(createTally())

/** Statistics of one inviter. */
export const deriveStats = (
  records: Iterable<InviteEventRecord>,
  userId: string,
  rules: CountingRules,
  filter: StatsFilter = {},
) => toStats(tallyInviters(records, rules, filter).get(userId) ?? createTally())

/** The most recent join of a member. */
export type LatestJoin = {
  readonly joinId: string
  /** Epoch milliseconds. */
  readonly joinedAt: number
  readonly left: boolean
  readonly classification: JoinClassification
  readonly invite: Attribution
}

export const deriveLatestJoin = (
  records: Iterable<InviteEventRecord>,
  userId: string,
): LatestJoin | null => {
  const join = replay(records).joins.findLast(({ record }) => record.userId === userId)
  if (!join) return null
  const { id, createdAt, attribution, inviterId, inviteCode, label, candidates } = join.record
  return {
    joinId: id,
    joinedAt: createdAt,
    left: join.left,
    classification: join.classification,
    invite: { type: attribution, inviterId, code: inviteCode, label, candidates },
  }
}

export type InvitedMember = {
  readonly userId: string
  /** Epoch milliseconds. */
  readonly joinedAt: number
  readonly status: 'regular' | 'left' | 'fake'
  /** `null` when the member used one of several invites of this inviter. */
  readonly inviteCode: string | null
}

const statusOf = ({ classification, left }: JoinState) => {
  if (classification === 'fake') return 'fake'
  return left ? 'left' : 'regular'
}

/** The most recent join of every member, oldest first. */
export const deriveMembers = (records: Iterable<InviteEventRecord>) => {
  const latest = new Map(replay(records).joins.map((join) => [join.record.userId, join]))
  return [...latest.values()]
    .sort((a, b) => a.order - b.order)
    .map((join) => ({ record: join.record, status: statusOf(join), leftAt: join.leftAt }))
}

/** The joins behind `regular`, `left` and `fake` of one inviter, oldest first. */
export const deriveInvitedMembers = (
  records: Iterable<InviteEventRecord>,
  inviterId: string,
  rules: CountingRules,
) => {
  const { joins, isReset } = replay(records)
  return joins
    .filter(
      (join) =>
        join.record.inviterId === inviterId &&
        !isReset(join.order, inviterId) &&
        isCounted(join, rules),
    )
    .map(
      (join): InvitedMember => ({
        userId: join.record.userId,
        joinedAt: join.record.createdAt,
        status: statusOf(join),
        inviteCode: join.record.inviteCode,
      }),
    )
}

/**
 * Inviters by `total`, highest first.
 * Ties go to whoever made their latest gain first, then to the lower user ID.
 */
export const deriveLeaderboard = (
  records: Iterable<InviteEventRecord>,
  rules: CountingRules,
  filter: StatsFilter = {},
) =>
  [...tallyInviters(records, rules, filter)]
    .map(([userId, tally]) => ({ entry: { userId, ...toStats(tally) }, tally }))
    .sort(
      (a, b) =>
        b.entry.total - a.entry.total ||
        a.tally.lastGainAt - b.tally.lastGainAt ||
        compareSnowflakes(a.entry.userId, b.entry.userId),
    )
    .map(({ entry }): LeaderboardEntry => entry)

const compareSnowflakes = (a: string, b: string) =>
  a.length - b.length || (a < b ? -1 : Number(a > b))

const deriveStatsBy = (
  records: Iterable<InviteEventRecord>,
  rules: CountingRules,
  filter: StatsFilter,
  keyOf: (source: Attributed) => string | null,
) => {
  const { tallies } = tallyBy(records, rules, filter, { keyOf, creditScopes: ['inviter', 'code'] })
  return new Map([...tallies].map(([key, tally]) => [key, toStats(tally)]))
}

/** Statistics by invite code. */
export const deriveCodeStats = (
  records: Iterable<InviteEventRecord>,
  rules: CountingRules,
  filter: StatsFilter = {},
) => deriveStatsBy(records, rules, filter, ({ inviteCode }) => inviteCode)

/** Statistics by campaign label. */
export const deriveLabelStats = (
  records: Iterable<InviteEventRecord>,
  rules: CountingRules,
  filter: StatsFilter = {},
) => deriveStatsBy(records, rules, filter, ({ label }) => label)

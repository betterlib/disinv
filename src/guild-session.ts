import { isAccountYoungerThan } from './account-age'
import {
  type Attribution,
  attributeBot,
  attributeJoins,
  countUnexplainedJoins,
  type InviteObservation,
} from './attribution'
import { findBotInviter } from './audit-log'
import { type CachedInvite, createInviteCache, type InviteDelta, readInviteList } from './cache'
import { DiscordRequestError } from './errors'
import type { GuildSyncResult } from './events'
import { createJoinRecords } from './join-records'
import type { GuildSettings } from './options'
import { readOwnPermissions } from './permissions'
import type { InviteEventRecord } from './records'
import { isRepeatedJoin } from './repeated-joins'
import { createSerialQueue } from './serial-queue'
import type { GuildLike, MemberLike } from './types'

const BOT_ADD = 28
const AUDIT_LOG_TOLERANCE_MS = 10_000
const MISSING_PERMISSIONS = 50013

/** Covers a list that already counts a join whose gateway event is still on its way. */
const UNCLAIMED_USES_MS = 5000

type PendingJoin<Member> = {
  readonly member: Member
  /** When the event arrived. */
  readonly joinedAt: number
  /** Copied on arrival, because discord.js reuses the member object for later events. */
  readonly joinedTimestamp: number | null
}

export type SessionDependencies<Member extends MemberLike> = {
  readonly joinWindowMs: number
  readonly tombstoneMs: number
  readonly settings: () => GuildSettings
  readonly createId: (now: number) => string
  readonly record: (records: readonly InviteEventRecord[]) => Promise<void>
  /** Returns the campaign label of an invite code. */
  readonly readLabels: () => Promise<(code: string) => string | null>
  /** Returns the recorded join times of those users who have not left. */
  readonly readOpenJoins: (userIds: ReadonlySet<string>) => Promise<ReadonlyMap<string, number>>
  readonly announceJoin: (member: Member, attribution: Attribution) => void
  /** Called after the members were announced, with the inviters who gained something. */
  readonly afterGain: (inviterIds: readonly string[]) => Promise<void>
  readonly reportError: (error: unknown) => void
}

const sumUses = (deltas: readonly InviteDelta[]) =>
  deltas.reduce((total, { uses }) => total + uses, 0)

const isMissingPermissions = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === MISSING_PERMISSIONS

/**
 * Attributes the joins of one guild. Everything that reads the invite list runs in one queue,
 * because two overlapping lists would report the same uses twice.
 */
export const createGuildSession = <Member extends MemberLike>(
  guild: GuildLike<Member>,
  {
    joinWindowMs,
    tombstoneMs,
    settings,
    createId,
    record,
    readLabels,
    readOpenJoins,
    announceJoin,
    afterGain,
    reportError,
  }: SessionDependencies<Member>,
) => {
  const cache = createInviteCache({ tombstoneMs })
  const enqueue = createSerialQueue()
  let pendingMembers: PendingJoin<Member>[] = []
  let pendingBots: PendingJoin<Member>[] = []
  let timer: NodeJS.Timeout | undefined
  let unclaimed: { readonly deltas: readonly InviteDelta[]; readonly at: number } | null = null
  let status: GuildSyncResult['status'] | 'pending' = 'pending'
  let lastSyncedAt: number | null = null

  const reportRequest = (what: string, cause: unknown) =>
    reportError(new DiscordRequestError(`Could not fetch ${what} of guild ${guild.id}.`, { cause }))

  const fetchList = async (): Promise<readonly CachedInvite[] | 'permissions' | 'failed'> => {
    if (readOwnPermissions(guild)?.manageGuild === false) return 'permissions'
    try {
      const invites = await guild.invites.fetch({ cache: false })
      return readInviteList(invites.values()) ?? 'permissions'
    } catch (error) {
      if (isMissingPermissions(error)) return 'permissions'
      reportRequest('the invites', error)
      return 'failed'
    }
  }

  const observeVanity = async () => {
    const code = guild.vanityURLCode
    // discord.js leaves the code undefined until an unavailable guild has arrived.
    if (!code) return 'none'
    if (!settings().fetchVanity) return 'unverified'
    try {
      const { uses } = await guild.fetchVanityData()
      const gained = cache.syncVanity({ code, uses })
      return gained === null ? 'unverified' : { code, uses: gained }
    } catch (error) {
      reportRequest('the vanity URL', error)
      return 'unverified'
    }
  }

  const takeUnclaimed = (now: number) => {
    const deltas = unclaimed && now - unclaimed.at <= UNCLAIMED_USES_MS ? unclaimed.deltas : []
    unclaimed = null
    return deltas
  }

  /** Drops waiting events about users who were already members, so that they explain no uses. */
  const dropRepeatedJoins = async () => {
    const userIds = new Set([...pendingMembers, ...pendingBots].map(({ member }) => member.id))
    if (userIds.size === 0) return
    const openJoins = await readOpenJoins(userIds)
    const isNew = ({ member, joinedAt, joinedTimestamp }: PendingJoin<Member>) =>
      !isRepeatedJoin({ joinedTimestamp, receivedAt: joinedAt }, openJoins.get(member.id))
    pendingMembers = pendingMembers.filter(isNew)
    pendingBots = pendingBots.filter(isNew)
  }

  /** Fetches the list and pairs it with the waiting members. */
  const observe = async (): Promise<{
    readonly joins: readonly PendingJoin<Member>[]
    readonly observation: InviteObservation
  }> => {
    const waiting = pendingMembers
    pendingMembers = []
    const requestedAt = Date.now()
    const list = await fetchList()
    const receivedAt = Date.now()

    if (typeof list === 'string') {
      status = list
      const observationStatus = list === 'failed' ? 'unknown' : list
      return { joins: waiting, observation: { status: observationStatus } }
    }

    const gained = cache.sync(list, { requestedAt, receivedAt })
    status = 'ready'
    lastSyncedAt = receivedAt
    if (gained === null) {
      // Without this first count, the first vanity join after a start could not be recognized.
      await observeVanity()
      return { joins: waiting, observation: { status: 'unknown' } }
    }

    const deltas = [...takeUnclaimed(receivedAt), ...gained]
    const late = pendingMembers
    const includesLate = late.length > 0 && sumUses(deltas) === waiting.length + late.length
    if (includesLate) pendingMembers = []
    const joins = includesLate ? [...waiting, ...late] : waiting

    if (joins.length === 0) {
      if (deltas.length > 0) unclaimed = { deltas, at: receivedAt }
      return { joins, observation: { status: 'unknown' } }
    }
    const unexplained = countUnexplainedJoins(joins.length, deltas)
    return {
      joins,
      observation: {
        status: 'compared',
        deltas,
        exhausted: unexplained > 0 ? cache.exhaustedBy(unexplained, receivedAt) : [],
        vanity: unexplained > 0 ? await observeVanity() : 'none',
      },
    }
  }

  const settle = async (
    joins: readonly PendingJoin<Member>[],
    result: Pick<ReturnType<typeof attributeJoins>, 'attribution' | 'credits'>,
  ) => {
    const { fakeAccountAgeMs } = settings()
    const members = joins.map(({ member, joinedAt }) => ({
      userId: member.id,
      bot: member.user.bot,
      joinedAt,
      classification:
        !member.user.bot && isAccountYoungerThan(member.id, fakeAccountAgeMs, joinedAt)
          ? ('fake' as const)
          : ('regular' as const),
    }))
    await record(
      createJoinRecords(members, result, { guildId: guild.id, createId, now: Date.now() }),
    )
    for (const { member } of joins) announceJoin(member, result.attribution)
    const inviterIds = [
      result.attribution.inviterId,
      ...result.credits.map(({ candidate }) => candidate.inviterId),
    ]
    await afterGain(inviterIds.filter((id) => id !== null))
  }

  const findBotAdder = async ({ member, joinedAt }: PendingJoin<Member>) => {
    if (!settings().fetchAuditLogs) return null
    try {
      const { entries } = await guild.fetchAuditLogs({ type: BOT_ADD, limit: 10 })
      return findBotInviter(entries.values(), {
        botId: member.id,
        joinedAt,
        toleranceMs: AUDIT_LOG_TOLERANCE_MS,
      })
    } catch (error) {
      reportRequest('the audit log', error)
      return null
    }
  }

  const settleBots = async () => {
    const bots = pendingBots
    pendingBots = []
    for (const bot of bots) {
      await settle([bot], { attribution: attributeBot(await findBotAdder(bot)), credits: [] })
    }
  }

  const settleMembers = async () => {
    const { joins, observation } = await observe()
    if (joins.length === 0) return
    const result = attributeJoins(joins.length, observation, await readLabels())
    cache.forget(result.usedCodes)
    await settle(joins, result)
  }

  const settlePending = async () => {
    clearTimeout(timer)
    timer = undefined
    await dropRepeatedJoins()
    await settleBots()
    if (pendingMembers.length > 0) await settleMembers()
    // Members who arrived during the request wait for a window of their own.
    if (pendingMembers.length > 0 || pendingBots.length > 0) schedule()
  }

  const schedule = () => {
    timer ??= setTimeout(() => {
      enqueue(settlePending).catch(reportError)
    }, joinWindowMs)
  }

  const waitingJoinsOf = (userId: string) =>
    [...pendingMembers, ...pendingBots].filter(({ member }) => member.id === userId)

  return {
    cache,

    join: (member: Member) => {
      const { joinedTimestamp } = member
      const isWaiting = waitingJoinsOf(member.id).some(
        (join) => join.joinedTimestamp === joinedTimestamp,
      )
      if (isWaiting) return
      const pending = member.user.bot ? pendingBots : pendingMembers
      pending.push({ member, joinedAt: Date.now(), joinedTimestamp })
      schedule()
    },

    /** Runs `task` after the join of the member was recorded, even if they left at once. */
    afterJoin: (userId: string, task: () => Promise<void>) => {
      // Joins that arrive after this call belong to a member who came back.
      const joins = waitingJoinsOf(userId)
      return enqueue(async () => {
        while (waitingJoinsOf(userId).some((join) => joins.includes(join))) await settlePending()
        await task()
      })
    },

    sync: () =>
      enqueue(async (): Promise<GuildSyncResult> => {
        await dropRepeatedJoins()
        await settleMembers()
        return { status: status === 'pending' ? 'failed' : status, invites: cache.size() }
      }),

    /** Settles the waiting members now instead of at the end of the window. */
    flush: () =>
      enqueue(async () => {
        while (pendingMembers.length > 0 || pendingBots.length > 0) await settlePending()
        clearTimeout(timer)
      }),

    /**
     * Drops the waiting members, for a guild that is no longer reachable.
     * Resolves once joins that are being attributed right now have been recorded.
     */
    discard: () => {
      clearTimeout(timer)
      pendingMembers = []
      pendingBots = []
      return enqueue(async () => {})
    },

    state: () => ({ status, lastSyncedAt, invites: cache.size() }),
  }
}

export type GuildSession<Member extends MemberLike> = ReturnType<typeof createGuildSession<Member>>

import { EventEmitter } from 'node:events'
import type { Attribution } from './attribution'
import { toCachedInvite } from './cache'
import { diagnoseClient, summarizeAttribution, type TrackerDiagnosis } from './diagnosis'
import {
  StorageDisabledError,
  TrackerDestroyedError,
  UnknownGuildError,
  UnsupportedByStoreError,
} from './errors'
import { createEventLog, type EventLog } from './event-log'
import type { GuildSyncResult, TrackerEventMap } from './events'
import { forEachConcurrent } from './for-each-concurrent'
import { createGuildSession, type GuildSession } from './guild-session'
import { type InviteTrackerOptions, resolveOptions, type StorageOption } from './options'
import { readOwnPermissions } from './permissions'
import { createRecordIdGenerator } from './record-id'
import type { InviteEventRecord } from './records'
import {
  deriveCodeStats,
  deriveInvitedMembers,
  deriveLatestJoin,
  deriveLeaderboard,
  deriveStats,
  EMPTY_STATS,
  type StatsFilter,
} from './stats'
import type { InviteStore, StoreCapabilities } from './store'
import { memoryStore } from './stores/memory'
import type { ClientLike, GuildLike, InviteLike, MemberLike } from './types'

const RESYNC_JITTER = 0.1

type MemoryStore = ReturnType<typeof memoryStore>

/** Capabilities of the configured storage, `null` with `storage: false`. */
export type CapabilitiesOf<Storage extends StorageOption> = Storage extends 'memory'
  ? MemoryStore['capabilities']
  : Storage extends InviteStore<infer Capabilities>
    ? Capabilities
    : null

/** Leaves out `since` and `until` when the store is known not to support them. */
export type StatsFilterFor<Capabilities> = Capabilities extends { readonly periodQuery: false }
  ? Omit<StatsFilter, 'since' | 'until'> & { readonly since?: never; readonly until?: never }
  : StatsFilter

export type LeaderboardOptions = {
  /** Default: 10. */
  readonly limit?: number
  /** Default: 0. */
  readonly offset?: number
}

/** Makes a method a type error on a tracker with `storage: false`. */
type WithStorage = { readonly capabilities: StoreCapabilities }

type InvitePayload = InviteLike & { readonly guild?: { readonly id: string } | null }

const openStorage = (storage: StorageOption): InviteStore | null => {
  if (storage === false) return null
  return storage === 'memory' ? memoryStore() : storage
}

const assertAmount = (amount: number) => {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError(`The amount must be a non-negative integer, received ${amount}.`)
  }
}

/**
 * Tracks which invite each member used, for discord.js v13 and v14.
 *
 * The client needs the Guilds, GuildMembers and GuildInvites intents. In each guild the bot needs
 * Manage Guild to read invite uses and Manage Channels to hear about new and deleted invites.
 * Use `diagnose()` to check them.
 *
 * @example
 * const tracker = new InviteTracker(client)
 * tracker.on('guildMemberAdd', (member, invite) => {
 *   console.log(member.id, invite.type, invite.inviterId)
 * })
 * await tracker.start()
 * await client.login(token)
 */
export class InviteTracker<
  Member extends MemberLike = MemberLike,
  Storage extends StorageOption = 'memory',
> extends EventEmitter<TrackerEventMap<Member, InviteTracker<Member, Storage>>> {
  /** What the storage can do, `null` with `storage: false`. */
  readonly capabilities: CapabilitiesOf<Storage>

  readonly #client: ClientLike<Member>
  readonly #options: ReturnType<typeof resolveOptions>
  readonly #log: EventLog | null
  readonly #createId = createRecordIdGenerator()
  readonly #sessions = new Map<string, GuildSession<Member>>()
  readonly #cleanups: (() => void)[] = []
  #resyncTimer: NodeJS.Timeout | undefined
  #started = false
  #initialSyncStarted = false
  #destroying: Promise<void> | undefined

  constructor(client: ClientLike<Member>, options: InviteTrackerOptions<Storage> = {}) {
    super({ captureRejections: true })
    const store = openStorage(options.storage ?? 'memory')
    this.#client = client
    this.#options = resolveOptions(options)
    this.#log = store && createEventLog(store, (error) => this.#reportError(error))
    this.capabilities = (store?.capabilities ?? null) as CapabilitiesOf<Storage>
  }

  /**
   * Starts listening. Call it before or after `client.login()`.
   *
   * It does not wait for the client, so awaiting it before the login is safe.
   * `clientReady` fires once all guilds have been synced.
   *
   * Rejects when the store cannot be opened. The tracker still listens in that case,
   * and keeps trying to write what it records.
   */
  async start() {
    this.#assertUsable()
    if (this.#started) return
    this.#started = true

    this.#listen('guildMemberAdd', (member: Member) => this.#handleJoin(member))
    this.#listen('guildMemberRemove', (member: Member) => this.#handleLeave(member))
    this.#listen('inviteCreate', (invite: InvitePayload) => {
      const session = invite.guild && this.#sessionOf(invite.guild.id)
      if (!session) return
      session.cache.add(toCachedInvite(invite), Date.now())
      this.#dispatch('inviteCreate', invite)
    })
    this.#listen('inviteDelete', (invite: InvitePayload) => {
      const session = invite.guild && this.#sessionOf(invite.guild.id)
      if (!session) return
      session.cache.remove(invite.code, Date.now())
      this.#dispatch('inviteDelete', invite)
    })
    this.#listen('guildCreate', (guild: GuildLike) => this.#syncInBackground(guild.id))
    this.#listen('guildAvailable', (guild: GuildLike) => this.#syncInBackground(guild.id))
    this.#listen('guildDelete', (guild: GuildLike) => {
      this.#sessions.get(guild.id)?.discard()
      this.#sessions.delete(guild.id)
      this.#log?.release(guild.id)
    })

    // `clientReady` does not exist in v13, and listening to `ready` causes a deprecation warning
    // in newer v14 releases. `shardReady` exists in both, but fires before the client is ready.
    const checkSoon = () => setImmediate(() => this.#startInitialSync())
    this.#listen('clientReady', checkSoon)
    this.#listen('shardReady', checkSoon)
    this.#startInitialSync()
    await this.#log?.open()
  }

  /**
   * Stops listening, records the joins that are still waiting, and closes the store.
   * Rejects when records could not be written. The tracker cannot be started again.
   */
  destroy() {
    this.#destroying ??= this.#shutDown()
    return this.#destroying
  }

  /** Compares the cached invites of a guild with Discord. */
  async syncGuild(guildId: string): Promise<GuildSyncResult> {
    this.#assertUsable()
    if (!this.#client.guilds.cache.get(guildId)) {
      throw new UnknownGuildError(`The client is not in guild ${guildId}.`)
    }
    const session = this.#sessionOf(guildId)
    if (!session) return { status: 'disabled', invites: 0 }
    const result = await session.sync()
    this.#dispatch('guildSync', guildId, result)
    return result
  }

  /** Syncs every guild, a few at a time. Failures are reported per guild with `guildSync`. */
  async syncAll() {
    this.#assertUsable()
    await forEachConcurrent(
      this.#client.guilds.cache.keys(),
      this.#options.syncConcurrency,
      async (guildId) => {
        // The bot may have left this guild, or the tracker stopped, while others were syncing.
        if (this.#destroying || !this.#client.guilds.cache.get(guildId)) return
        await this.syncGuild(guildId)
      },
    )
  }

  /** Invite counts of one inviter. */
  async fetchStats(
    this: this & WithStorage,
    guildId: string,
    userId: string,
    filter: StatsFilterFor<CapabilitiesOf<Storage>> = {},
  ) {
    const records = await this.#readForQuery(guildId, filter)
    return deriveStats(records, userId, this.#options.settingsOf(guildId), filter)
  }

  /**
   * Inviters by total, highest first.
   *
   * @example
   * await tracker.fetchLeaderboard(guildId, { limit: 5, since: Date.now() - 7 * 86_400_000 })
   */
  async fetchLeaderboard(
    this: this & WithStorage,
    guildId: string,
    options: LeaderboardOptions & StatsFilterFor<CapabilitiesOf<Storage>> = {},
  ) {
    const { limit = 10, offset = 0 } = options
    const records = await this.#readForQuery(guildId, options)
    const entries = deriveLeaderboard(records, this.#options.settingsOf(guildId), options)
    return entries.slice(offset, offset + limit)
  }

  /** How a member joined last, or `null` when that was not recorded. */
  async fetchInviter(this: this & WithStorage, guildId: string, memberId: string) {
    return deriveLatestJoin(await this.#read(guildId), memberId)
  }

  /**
   * Members who were certainly invited by a user, oldest first.
   * Ambiguous joins are listed only when all their candidates belong to that user.
   */
  async fetchInvitedMembers(this: this & WithStorage, guildId: string, userId: string) {
    return deriveInvitedMembers(
      await this.#read(guildId),
      userId,
      this.#options.settingsOf(guildId),
    )
  }

  /** Counts of one invite code. `bonus` is always 0, because bonuses belong to inviters. */
  async fetchInviteStats(
    this: this & WithStorage,
    guildId: string,
    code: string,
    filter: StatsFilterFor<CapabilitiesOf<Storage>> = {},
  ) {
    const records = await this.#readForQuery(guildId, filter)
    const stats = deriveCodeStats(records, this.#options.settingsOf(guildId), filter)
    return stats.get(code) ?? EMPTY_STATS
  }

  /** Adds to the bonus of an inviter and returns the new stats. */
  async addBonus(this: this & WithStorage, guildId: string, userId: string, amount: number) {
    assertAmount(amount)
    return this.#changeBonus(guildId, userId, amount)
  }

  /** Subtracts from the bonus of an inviter, below zero if needed, and returns the new stats. */
  async removeBonus(this: this & WithStorage, guildId: string, userId: string, amount: number) {
    assertAmount(amount)
    return this.#changeBonus(guildId, userId, -amount)
  }

  /** Starts counting from zero again, for one inviter or for the whole guild. */
  async resetStats(this: this & WithStorage, guildId: string, userId?: string) {
    await this.#append({ ...this.#recordBase(guildId), type: 'reset', userId: userId ?? null })
  }

  /** Reports missing intents and permissions, sync state and how many joins could be attributed. */
  async diagnose(guildId?: string): Promise<TrackerDiagnosis> {
    this.#assertUsable()
    const guildIds = guildId === undefined ? this.#client.guilds.cache.keys() : [guildId]
    const guilds = await Promise.all(
      [...guildIds].map(async (id) => {
        const guild = this.#client.guilds.cache.get(id)
        if (!guild) throw new UnknownGuildError(`The client is not in guild ${id}.`)
        const session = this.#sessionOf(id)
        const state = session?.state() ?? { status: 'disabled', invites: 0, lastSyncedAt: null }
        return {
          guildId: id,
          status: state.status,
          permissions: readOwnPermissions(guild),
          cachedInvites: state.invites,
          lastSyncedAt: state.lastSyncedAt,
          attribution: this.#log && summarizeAttribution(await this.#log.read(id)),
        } as const
      }),
    )
    return { ...diagnoseClient(this.#client), storage: this.capabilities, guilds }
  }

  /** Receives rejections of async listeners, see `captureRejections` in Node.js. */
  [Symbol.for('nodejs.rejection')](error: unknown) {
    this.#reportError(error)
  }

  #assertUsable() {
    if (this.#destroying) throw new TrackerDestroyedError('The tracker was destroyed.')
  }

  // biome-ignore lint/suspicious/noExplicitAny: each caller states the payload of its own event.
  #listen(event: string, listener: (...args: any[]) => void) {
    this.#client.on(event, listener)
    this.#cleanups.push(() => this.#client.off(event, listener))
  }

  /** A throwing listener must not keep the other members of a batch from being announced. */
  #dispatch<Name extends keyof TrackerEventMap>(
    event: Name,
    ...args: TrackerEventMap<Member, InviteTracker<Member, Storage>>[Name]
  ) {
    try {
      ;(this as EventEmitter).emit(event, ...args)
    } catch (error) {
      this.#reportError(error)
    }
  }

  #reportError(error: unknown) {
    if (this.listenerCount('error') > 0) {
      this.emit('error', error)
      return
    }
    // An unhandled `error` event would end the whole bot because of one failed request.
    process.emitWarning(error instanceof Error ? error : String(error))
  }

  /** `null` for a guild that is unknown or disabled. */
  #sessionOf(guildId: string) {
    const guild = this.#client.guilds.cache.get(guildId)
    if (!guild || !this.#options.settingsOf(guildId).enabled) return null
    const existing = this.#sessions.get(guildId)
    if (existing) return existing

    const session = createGuildSession(guild, {
      joinWindowMs: this.#options.joinWindowMs,
      tombstoneMs: this.#options.tombstoneMs,
      settings: () => this.#options.settingsOf(guildId),
      createId: this.#createId,
      record: async (records) => this.#log?.append(records),
      announceJoin: (member, attribution) => this.#dispatch('guildMemberAdd', member, attribution),
      reportError: (error) => this.#reportError(error),
    })
    this.#sessions.set(guildId, session)
    return session
  }

  #handleJoin(member: Member) {
    this.#sessionOf(member.guild.id)?.join(member)
  }

  #handleLeave(member: Member) {
    const guildId = member.guild.id
    const leftAt = Date.now()
    this.#sessionOf(guildId)
      ?.afterJoin(member.id, async () => {
        this.#dispatch(
          'guildMemberRemove',
          member,
          await this.#recordLeave(guildId, member.id, leftAt),
        )
      })
      .catch((error: unknown) => this.#reportError(error))
  }

  async #recordLeave(guildId: string, userId: string, leftAt: number): Promise<Attribution | null> {
    if (!this.#log) return null
    const join = deriveLatestJoin(await this.#log.read(guildId), userId)
    const openJoin = join?.left === false ? join : null
    const base = { guildId, createdAt: leftAt, userId } as const
    const leave: InviteEventRecord = {
      ...base,
      id: this.#createId(leftAt),
      type: 'leave',
      joinId: openJoin?.joinId ?? null,
    }
    if (!openJoin) {
      await this.#log.append([leave])
      return null
    }

    const { fakeLeaveMs } = this.#options.settingsOf(guildId)
    const leftTooSoon =
      openJoin.classification === 'regular' &&
      openJoin.invite.type !== 'bot' &&
      leftAt - openJoin.joinedAt < fakeLeaveMs
    const reclassify: InviteEventRecord = {
      ...base,
      id: this.#createId(leftAt),
      type: 'reclassify',
      joinId: openJoin.joinId,
      classification: 'fake',
    }
    await this.#log.append(leftTooSoon ? [leave, reclassify] : [leave])
    return openJoin.invite
  }

  #syncInBackground(guildId: string) {
    this.syncGuild(guildId).catch((error: unknown) => this.#reportError(error))
  }

  #startInitialSync() {
    if (this.#initialSyncStarted || this.#destroying || !this.#client.isReady()) return
    this.#initialSyncStarted = true
    this.syncAll()
      .then(() => {
        if (this.#destroying) return
        this.#dispatch('clientReady', this)
        this.#scheduleResync()
      })
      .catch((error: unknown) => this.#reportError(error))
  }

  #scheduleResync() {
    const { resyncIntervalMs } = this.#options
    if (resyncIntervalMs === 0 || this.#destroying) return
    // Spreads the requests of several shards or bots that started together.
    const jitter = 1 + (Math.random() * 2 - 1) * RESYNC_JITTER
    this.#resyncTimer = setTimeout(() => {
      Promise.all([this.syncAll(), this.#log?.retry()])
        .catch((error: unknown) => this.#reportError(error))
        .finally(() => this.#scheduleResync())
    }, resyncIntervalMs * jitter)
    this.#resyncTimer.unref()
  }

  async #shutDown() {
    for (const cleanup of this.#cleanups) cleanup()
    clearTimeout(this.#resyncTimer)
    await Promise.all([...this.#sessions.values()].map((session) => session.flush()))
    await this.#log?.close()
  }

  #requireLog() {
    this.#assertUsable()
    if (!this.#log) throw new StorageDisabledError('This needs a storage, but storage is false.')
    return this.#log
  }

  async #read(guildId: string) {
    return this.#requireLog().read(guildId)
  }

  async #readForQuery(guildId: string, { since, until }: StatsFilter) {
    const log = this.#requireLog()
    const filtersPeriod = since !== undefined || until !== undefined
    if (filtersPeriod && !this.capabilities?.periodQuery) {
      throw new UnsupportedByStoreError('This store does not support since and until.')
    }
    return log.read(guildId)
  }

  #recordBase(guildId: string) {
    const now = Date.now()
    return { id: this.#createId(now), guildId, createdAt: now }
  }

  async #append(record: InviteEventRecord) {
    await this.#requireLog().append([record])
  }

  async #changeBonus(guildId: string, userId: string, amount: number) {
    await this.#append({ ...this.#recordBase(guildId), type: 'bonus', userId, amount })
    return deriveStats(await this.#read(guildId), userId, this.#options.settingsOf(guildId))
  }
}

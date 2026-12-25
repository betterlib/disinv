import { EventEmitter } from 'node:events'
import { type ActivityOptions, deriveActivity } from './activity'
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
import { deriveLabels, type InviteLabel } from './labels'
import { mergeRecords } from './merge-records'
import { deriveNewMilestones } from './milestones'
import { type InviteTrackerOptions, resolveOptions, type StorageOption } from './options'
import { ownsGuild } from './owns-guild'
import { readOwnPermissions } from './permissions'
import { createRecordIdGenerator } from './record-id'
import type { InviteEventRecord } from './records'
import { removeUser } from './remove-user'
import { deriveOpenJoins } from './repeated-joins'
import { dropExpired } from './retention'
import { createSerialQueue } from './serial-queue'
import {
  deriveCodeStats,
  deriveInvitedMembers,
  deriveLabelStats,
  deriveLatestJoin,
  deriveLeaderboard,
  deriveStats,
  EMPTY_STATS,
  type StatsFilter,
} from './stats'
import type { InviteStore, StoreCapabilities } from './store'
import { memoryStore } from './stores/memory'
import { FORMAT_VERSION, parseSnapshotContent } from './stores/shared/snapshot-content'
import type { ClientLike, GuildLike, InviteLike, MemberLike } from './types'

const RESYNC_JITTER = 0.1
const RETENTION_CHECK_MS = 86_400_000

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

/** Everything a store holds, in the format of `jsonStore`. */
export type ExportedData = {
  readonly version: typeof FORMAT_VERSION
  readonly events: readonly InviteEventRecord[]
}

export type ImportOptions = {
  /**
   * `"merge"` adds the events that are not there yet. `"replace"` first deletes what is stored
   * for the guilds in the data, and leaves other guilds alone. Default: `"merge"`.
   */
  readonly mode?: 'merge' | 'replace'
  /** Import only this guild. */
  readonly guildId?: string
}

export type ImportResult = {
  readonly imported: number
  /** Events that were already there. */
  readonly skipped: number
}

/** Makes a method a type error when the store is known not to support periods. */
type WithPeriods<Capabilities> = Capabilities extends { readonly periodQuery: false }
  ? never
  : WithStorage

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
  readonly #enqueueMilestones = createSerialQueue()
  /** Work that must finish before the store is closed. */
  readonly #background = new Set<Promise<void>>()
  #resyncTimer: NodeJS.Timeout | undefined
  #retentionTimer: NodeJS.Timeout | undefined
  #started = false
  #initialSyncStarted = false
  #destroying: Promise<void> | undefined

  constructor(client: ClientLike<Member>, options: InviteTrackerOptions<Storage> = {}) {
    super({ captureRejections: true })
    const store = openStorage(options.storage ?? 'memory')
    this.#client = client
    this.#options = resolveOptions(options)
    if (!store && options.milestones?.length) {
      throw new StorageDisabledError('milestones needs a storage, but storage is false.')
    }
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
      const session = this.#sessions.get(guild.id)
      this.#sessions.delete(guild.id)
      this.#runInBackground(this.#forgetGuild(guild.id, session))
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

  /** Counts of all invites with a campaign label, see `setLabel`. */
  async fetchLabelStats(
    this: this & WithStorage,
    guildId: string,
    label: string,
    period: StatsFilterFor<CapabilitiesOf<Storage>> = {},
  ) {
    const records = await this.#readForQuery(guildId, period)
    const filter = { ...period, label }
    const stats = deriveLabelStats(records, this.#options.settingsOf(guildId), filter)
    return stats.get(label) ?? EMPTY_STATS
  }

  /**
   * Joins and leaves per day or week, oldest first, including days without any.
   * Bots are left out unless `countBots` is on.
   *
   * @example
   * const weekAgo = Date.now() - 7 * 86_400_000
   * await tracker.fetchActivity(guildId, { interval: 'day', since: weekAgo, timeZone: 'Asia/Tokyo' })
   * // => [{ date: '2026-12-18', joins: 4, fake: 1, leaves: 2 }, ...]
   */
  async fetchActivity(
    this: this & WithPeriods<CapabilitiesOf<Storage>>,
    guildId: string,
    options: ActivityOptions,
  ) {
    const records = await this.#read(guildId)
    this.#assertPeriods()
    const { countBots } = this.#options.settingsOf(guildId)
    return deriveActivity(records, { countBots, now: Date.now() }, options)
  }

  /**
   * Gives an invite code a campaign label, or removes it with `null`. Several codes can share one.
   * Applies to later joins. Works for the vanity code as well.
   *
   * @example
   * await tracker.setLabel(guildId, invite.code, 'spring-campaign')
   * await tracker.fetchLabelStats(guildId, 'spring-campaign')
   */
  async setLabel(this: this & WithStorage, guildId: string, code: string, label: string | null) {
    if (label === '') throw new RangeError('The label is empty. Pass null to remove it.')
    await this.#append({ ...this.#recordBase(guildId), type: 'label', inviteCode: code, label })
  }

  /** The invite codes that have a campaign label at the moment. */
  async fetchLabels(this: this & WithStorage, guildId: string) {
    const labels = deriveLabels(await this.#read(guildId))
    return Array.from(labels, ([code, label]): InviteLabel => ({ code, label }))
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

  /**
   * Returns the stored events of one guild, or of all guilds that belong to the shards of this
   * client. As JSON text, the result is a valid file for `jsonStore`.
   *
   * @example
   * await writeFile('backup.json', JSON.stringify(await tracker.exportData()))
   */
  async exportData(
    this: this & WithStorage,
    { guildId }: { readonly guildId?: string } = {},
  ): Promise<ExportedData> {
    const guildIds = guildId === undefined ? await this.#ownGuildIds() : [guildId]
    const events: InviteEventRecord[] = []
    for (const id of guildIds) {
      for (const record of await this.#read(id)) events.push(record)
      this.#releaseUnlessJoined(id)
    }
    return { version: FORMAT_VERSION, events }
  }

  /**
   * Imports data from `exportData`, a JSON store file or a table. The data is checked as a whole
   * before anything is written. Importing the same data twice with `"merge"` changes nothing.
   * Guilds are written one after another, so a failed write can leave some of them imported.
   *
   * @example
   * await tracker.importData(JSON.parse(await readFile('backup.json', 'utf8')))
   */
  async importData(
    this: this & WithStorage,
    data: unknown,
    { mode = 'merge', guildId }: ImportOptions = {},
  ): Promise<ImportResult> {
    const log = this.#requireLog()
    const selected = parseSnapshotContent(data).filter(
      (record) => guildId === undefined || record.guildId === guildId,
    )
    if (guildId !== undefined && selected.length === 0) {
      throw new RangeError(`The data has no events of guild ${guildId}.`)
    }
    const eventsByGuild = new Map<string, Map<string, InviteEventRecord>>()
    for (const record of selected) {
      const events = eventsByGuild.get(record.guildId) ?? new Map<string, InviteEventRecord>()
      if (!events.has(record.id)) events.set(record.id, record)
      eventsByGuild.set(record.guildId, events)
    }

    let imported = 0
    const forNewGuilds: InviteEventRecord[] = []
    for (const [id, events] of eventsByGuild) {
      const existing = await log.read(id)
      const known = new Set(mode === 'merge' ? existing.map((record) => record.id) : [])
      const added = [...events.values()].filter((record) => !known.has(record.id))
      imported += added.length
      // One write for all of these, because some stores write the whole file each time.
      if (existing.length === 0) for (const record of added) forNewGuilds.push(record)
      else if (mode === 'replace') await log.rewrite(id, () => added)
      else if (added.length > 0) await log.rewrite(id, (records) => mergeRecords(records, added))
      this.#releaseUnlessJoined(id)
    }
    if (forNewGuilds.length > 0) await log.insert(forNewGuilds)
    return { imported, skipped: selected.length - imported }
  }

  /** Deletes everything that is stored for a guild, also from backups. */
  async deleteGuildData(this: this & WithStorage, guildId: string) {
    await this.#requireLog().rewrite(guildId, () => [])
    this.#releaseUnlessJoined(guildId)
  }

  /**
   * Deletes what is stored about a user in a guild, also from backups: their joins, leaves,
   * bonuses and milestones. Members they invited stay, but without an inviter.
   *
   * The joins of the user no longer count for whoever invited them. Later events of the user
   * are recorded again.
   */
  async deleteUserData(this: this & WithStorage, guildId: string, userId: string) {
    await this.#requireLog().rewrite(guildId, (records) => removeUser(records, userId))
    this.#releaseUnlessJoined(guildId)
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
      readLabels: () => this.#readLabels(guildId),
      readOpenJoins: (userIds) => this.#readOpenJoins(guildId, userIds),
      announceJoin: (member, attribution) => this.#dispatch('guildMemberAdd', member, attribution),
      afterGain: (inviterIds) => this.#announceMilestones(guildId, inviterIds),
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

  /** A join must be recorded even when its label cannot be read. */
  async #readLabels(guildId: string) {
    try {
      const labels = deriveLabels((await this.#log?.read(guildId)) ?? [])
      return (code: string) => labels.get(code) ?? null
    } catch (error) {
      this.#reportError(error)
      return () => null
    }
  }

  /** A join must be recorded even when the earlier ones cannot be read. */
  async #readOpenJoins(guildId: string, userIds: ReadonlySet<string>) {
    try {
      return deriveOpenJoins((await this.#log?.read(guildId)) ?? [], userIds)
    } catch (error) {
      this.#reportError(error)
      return new Map<string, number>()
    }
  }

  async #announceMilestones(guildId: string, userIds: readonly string[]) {
    const log = this.#log
    const settings = this.#options.settingsOf(guildId)
    if (!log || settings.milestones.length === 0 || userIds.length === 0) return
    try {
      // One at a time, or two gains at once would both find the same milestone unannounced.
      const reached = await this.#enqueueMilestones(async () => {
        const records = await log.read(guildId)
        const found = deriveNewMilestones(records, userIds, settings.milestones, settings)
        await log.append(
          found.map((milestone) => ({
            ...this.#recordBase(guildId),
            type: 'milestone',
            ...milestone,
          })),
        )
        return found
      })
      for (const { userId, amount } of reached) {
        this.#dispatch('milestone', guildId, userId, amount)
      }
    } catch (error) {
      this.#reportError(error)
    }
  }

  async #forgetGuild(guildId: string, session: GuildSession<Member> | undefined) {
    await session?.discard()
    if (this.#options.settingsOf(guildId).deleteOnGuildDelete) {
      await this.#log?.rewrite(guildId, () => [])
    }
    this.#releaseUnlessJoined(guildId)
  }

  async #dropExpired() {
    for (const guildId of await this.#ownGuildIds()) {
      if (this.#destroying) return
      const { retentionMs } = this.#options.settingsOf(guildId)
      if (retentionMs === 0) continue
      const cutoff = Date.now() - retentionMs
      try {
        const records = await this.#log?.read(guildId)
        if (records && dropExpired(records, cutoff).length < records.length) {
          await this.#log?.rewrite(guildId, (current) => dropExpired(current, cutoff))
        }
      } catch (error) {
        this.#reportError(error)
      }
      this.#releaseUnlessJoined(guildId)
    }
  }

  async #ownGuildIds() {
    const guildIds = (await this.#log?.guildIds()) ?? []
    return guildIds.filter((guildId) => ownsGuild(this.#client, guildId))
  }

  /** Frees the memory of a guild that no event will ask for. */
  #releaseUnlessJoined(guildId: string) {
    if (!this.#client.guilds.cache.get(guildId)) this.#log?.release(guildId)
  }

  #runInBackground(work: Promise<void>) {
    const reported = work
      .catch((error: unknown) => this.#reportError(error))
      .finally(() => this.#background.delete(reported))
    this.#background.add(reported)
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
        this.#scheduleRetention()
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

  #scheduleRetention() {
    if (!this.#log) return
    this.#runInBackground(this.#dropExpired())
    this.#retentionTimer = setInterval(
      () => this.#runInBackground(this.#dropExpired()),
      RETENTION_CHECK_MS,
    )
    this.#retentionTimer.unref()
  }

  async #shutDown() {
    for (const cleanup of this.#cleanups) cleanup()
    clearTimeout(this.#resyncTimer)
    clearInterval(this.#retentionTimer)
    await Promise.all([...this.#sessions.values()].map((session) => session.flush()))
    await Promise.all(this.#background)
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
    if (since !== undefined || until !== undefined) this.#assertPeriods()
    return log.read(guildId)
  }

  #assertPeriods() {
    if (this.capabilities?.periodQuery) return
    throw new UnsupportedByStoreError('This store does not support statistics by period.')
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
    if (amount > 0) await this.#announceMilestones(guildId, [userId])
    return deriveStats(await this.#read(guildId), userId, this.#options.settingsOf(guildId))
  }
}

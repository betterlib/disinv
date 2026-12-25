import type { CountingRules } from './stats'
import type { InviteStore } from './store'

const SECOND = 1000
const MINUTE = 60 * SECOND
const DAY = 24 * 60 * MINUTE

// Node.js fires a longer timer immediately instead of waiting.
const LONGEST_TIMER_MS = 2 ** 31 - 1

/** Settings that can differ between guilds. */
export type GuildSettings = CountingRules & {
  /** Track this guild. Default: `true`. */
  readonly enabled: boolean
  /** Read vanity URL uses when no invite explains a join. Default: `true`. */
  readonly fetchVanity: boolean
  /** Look up who added a bot. Needs View Audit Log. Default: `false`. */
  readonly fetchAuditLogs: boolean
  /** Joins of accounts younger than this are fake. `0` disables it. Default: 7 days. */
  readonly fakeAccountAgeMs: number
  /** Members who leave sooner than this become fake. `0` disables it. Default: 24 hours. */
  readonly fakeLeaveMs: number
  /**
   * Totals that fire the `milestone` event, for example `[10, 25, 50]`. Needs a storage.
   * Totals that an inviter passed earlier are announced the next time they gain an invite.
   */
  readonly milestones: readonly number[]
  /**
   * Delete records that are older than this. Checked at the start and once a day.
   * Statistics then cover only this period. `0` keeps everything. Default: 0.
   *
   * Current labels and announced milestones are kept.
   */
  readonly retentionMs: number
  /**
   * Delete the data of a guild when the bot is removed from it. Not noticed while the bot is
   * offline, see `deleteGuildData`. Default: `false`.
   */
  readonly deleteOnGuildDelete: boolean
}

export type GuildOverrides =
  | Readonly<Record<string, Partial<GuildSettings>>>
  | ((guildId: string) => Partial<GuildSettings> | undefined)

/** `false` stores nothing, `"memory"` keeps data until the process exits. */
export type StorageOption = false | 'memory' | InviteStore

/** Options of `InviteTracker`. Guild settings given here apply to every guild. */
export type InviteTrackerOptions<Storage extends StorageOption = StorageOption> =
  Partial<GuildSettings> & {
    /** Default: `"memory"`. */
    readonly storage?: Storage
    /** Settings per guild, by guild ID or from a function. */
    readonly guilds?: GuildOverrides
    /** How long to collect joins before one invite list is fetched for all. Default: 300. */
    readonly joinWindowMs?: number
    /** How long a deleted invite can still explain a join. Default: 60 seconds. */
    readonly tombstoneMs?: number
    /** Time between full resyncs, varied by 10 percent. `0` disables them. Default: 30 minutes. */
    readonly resyncIntervalMs?: number
    /** Guilds synced at the same time. Default: 3. */
    readonly syncConcurrency?: number
  }

const DEFAULT_GUILD_SETTINGS: GuildSettings = {
  enabled: true,
  fetchVanity: true,
  fetchAuditLogs: false,
  countBots: false,
  countSelfInvites: false,
  countRejoins: false,
  fakeAccountAgeMs: 7 * DAY,
  fakeLeaveMs: DAY,
  milestones: [],
  retentionMs: 0,
  deleteOnGuildDelete: false,
}

const assertDuration = (name: string, value: number, longest = Number.MAX_SAFE_INTEGER) => {
  if (!(value >= 0 && value <= longest)) {
    throw new RangeError(`${name} must be between 0 and ${longest}, received ${value}.`)
  }
}

const applySettings = (base: GuildSettings, overrides: Partial<GuildSettings>): GuildSettings => {
  const settings = {
    enabled: overrides.enabled ?? base.enabled,
    fetchVanity: overrides.fetchVanity ?? base.fetchVanity,
    fetchAuditLogs: overrides.fetchAuditLogs ?? base.fetchAuditLogs,
    countBots: overrides.countBots ?? base.countBots,
    countSelfInvites: overrides.countSelfInvites ?? base.countSelfInvites,
    countRejoins: overrides.countRejoins ?? base.countRejoins,
    fakeAccountAgeMs: overrides.fakeAccountAgeMs ?? base.fakeAccountAgeMs,
    fakeLeaveMs: overrides.fakeLeaveMs ?? base.fakeLeaveMs,
    milestones: [...(overrides.milestones ?? base.milestones)].sort((a, b) => a - b),
    retentionMs: overrides.retentionMs ?? base.retentionMs,
    deleteOnGuildDelete: overrides.deleteOnGuildDelete ?? base.deleteOnGuildDelete,
  }
  assertDuration('fakeAccountAgeMs', settings.fakeAccountAgeMs)
  assertDuration('fakeLeaveMs', settings.fakeLeaveMs)
  assertDuration('retentionMs', settings.retentionMs)
  for (const milestone of settings.milestones) {
    if (!Number.isSafeInteger(milestone) || milestone < 1) {
      throw new RangeError(`milestones must be positive integers, received ${milestone}.`)
    }
  }
  return settings
}

export const resolveOptions = (options: InviteTrackerOptions) => {
  const {
    guilds = {},
    joinWindowMs = 300,
    tombstoneMs = MINUTE,
    resyncIntervalMs = 30 * MINUTE,
    syncConcurrency = 3,
  } = options
  assertDuration('joinWindowMs', joinWindowMs, LONGEST_TIMER_MS)
  assertDuration('tombstoneMs', tombstoneMs)
  assertDuration('resyncIntervalMs', resyncIntervalMs, Math.floor(LONGEST_TIMER_MS / 1.1))
  if (!Number.isInteger(syncConcurrency) || syncConcurrency < 1) {
    throw new RangeError(`syncConcurrency must be a positive integer, received ${syncConcurrency}.`)
  }

  const shared = applySettings(DEFAULT_GUILD_SETTINGS, options)
  const overridesOf = typeof guilds === 'function' ? guilds : (guildId: string) => guilds[guildId]

  return {
    joinWindowMs,
    tombstoneMs,
    resyncIntervalMs,
    syncConcurrency,
    settingsOf: (guildId: string) => applySettings(shared, overridesOf(guildId) ?? {}),
  }
}

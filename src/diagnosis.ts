import type { Attribution } from './attribution'
import type { GuildSyncResult } from './events'
import type { OwnPermissions } from './permissions'
import type { InviteEventRecord } from './records'
import type { StoreCapabilities } from './store'
import type { ClientLike } from './types'

const GUILDS = 1n << 0n
const GUILD_MEMBERS = 1n << 1n
const GUILD_INVITES = 1n << 6n

/** `Partials.GuildMember` in v14 and its v13 name. */
const GUILD_MEMBER_PARTIALS: readonly unknown[] = [2, 'GUILD_MEMBER']

export type AttributionSummary = {
  /** Recorded joins of members who are not bots. */
  readonly joins: number
  readonly byType: Readonly<Record<Attribution['type'], number>>
  /** Share of `normal` and `vanity`, from 0 to 1. `null` without joins. */
  readonly successRate: number | null
}

export type GuildDiagnosis = {
  readonly guildId: string
  readonly status: GuildSyncResult['status'] | 'pending'
  /** `null` while the bot's own member is not cached. */
  readonly permissions: OwnPermissions | null
  readonly cachedInvites: number
  /** Epoch milliseconds, `null` before the first successful sync. */
  readonly lastSyncedAt: number | null
  /** `null` with `storage: false`. */
  readonly attribution: AttributionSummary | null
}

export type TrackerDiagnosis = {
  /** Gateway intents of the client. All three are required. */
  readonly intents: {
    readonly guilds: boolean
    /** Privileged. Must also be enabled in the Developer Portal, which cannot be checked here. */
    readonly guildMembers: boolean
    readonly guildInvites: boolean
  }
  /**
   * Whether the client has the GuildMember partial. Without it, discord.js does not report
   * that a member left when the member was not cached, so `left` stays too low.
   */
  readonly guildMemberPartial: boolean
  /** `null` with `storage: false`. */
  readonly storage: StoreCapabilities | null
  readonly guilds: readonly GuildDiagnosis[]
}

/** v13 resolves the intents to a number, v14 to a bit field object. */
const readIntentBits = (intents: unknown) => {
  if (typeof intents === 'number' || typeof intents === 'bigint') return BigInt(intents)
  if (typeof intents === 'object' && intents !== null && 'bitfield' in intents) {
    return BigInt(intents.bitfield as number)
  }
  throw new TypeError('Could not read the intents of the client.')
}

export const diagnoseClient = ({ options }: Pick<ClientLike, 'options'>) => {
  const bits = readIntentBits(options.intents)
  return {
    intents: {
      guilds: (bits & GUILDS) !== 0n,
      guildMembers: (bits & GUILD_MEMBERS) !== 0n,
      guildInvites: (bits & GUILD_INVITES) !== 0n,
    },
    guildMemberPartial: (options.partials ?? []).some((partial) =>
      GUILD_MEMBER_PARTIALS.includes(partial),
    ),
  }
}

export const summarizeAttribution = (records: Iterable<InviteEventRecord>): AttributionSummary => {
  const byType = { normal: 0, vanity: 0, bot: 0, ambiguous: 0, permissions: 0, unknown: 0 }
  for (const record of records) {
    if (record.type === 'join') byType[record.attribution] += 1
  }
  const { normal, vanity, ambiguous, permissions, unknown } = byType
  const joins = normal + vanity + ambiguous + permissions + unknown
  return { joins, byType, successRate: joins === 0 ? null : (normal + vanity) / joins }
}

import type { BotAddEntry } from './audit-log'

// Guilds and members need separate cache types. With one shared type nested in itself,
// TypeScript stops early and infers MemberLike instead of the GuildMember of the client.
type GuildCacheLike<Guild> = {
  get(id: string): Guild | undefined
  keys(): Iterable<string>
}
type MemberCacheLike<Member> = {
  get(id: string): Member | undefined
}

// biome-ignore lint/suspicious/noExplicitAny: discord.js listeners are typed per event, and only any fits them all.
type ClientListener = (...args: any[]) => void

/** The parts of a discord.js `User` that disinv reads. */
export type UserLike = {
  readonly id: string
  readonly bot: boolean
}

/** The parts of a discord.js `GuildMember` that disinv reads. Works with v13 and v14. */
export type MemberLike = {
  readonly id: string
  readonly user: UserLike
  /** Epoch milliseconds by the clock of Discord. `null` when Discord did not send it. */
  readonly joinedTimestamp: number | null
  readonly guild: { readonly id: string }
}

/** The parts of a discord.js `Invite` that disinv reads. */
export type InviteLike = {
  readonly code: string
  readonly uses: number | null
  readonly maxUses: number | null
  readonly inviterId: string | null
  readonly expiresTimestamp: number | null
}

/** The bot's own member, read only for its guild-wide permissions. */
export type OwnMemberLike = {
  readonly permissions: { readonly bitfield: bigint | number }
}

/** The result of `Guild#fetchVanityData`. */
export type VanityLike = {
  readonly code: string | null
  readonly uses: number
}

/**
 * The parts of a discord.js `Guild` that disinv reads.
 *
 * Older v13 releases expose the bot's own member as `guild.me`, v14 as `guild.members.me`.
 */
export type GuildLike<Member extends MemberLike = MemberLike> = {
  readonly id: string
  readonly vanityURLCode: string | null
  readonly me?: OwnMemberLike | null
  readonly members: {
    readonly cache: MemberCacheLike<Member>
    readonly me?: OwnMemberLike | null
  }
  readonly invites: {
    fetch(options: { cache: boolean }): Promise<ReadonlyMap<string, InviteLike>>
  }
  fetchVanityData(): Promise<VanityLike>
  /** `28` is the audit log action for adding a bot. */
  fetchAuditLogs(options: {
    type: 28
    limit: number
  }): Promise<{ readonly entries: ReadonlyMap<string, BotAddEntry> }>
}

/** The parts of a discord.js `Client` that disinv reads. */
export type ClientLike<Member extends MemberLike = MemberLike> = {
  readonly guilds: { readonly cache: GuildCacheLike<GuildLike<Member>> }
  readonly options: {
    readonly intents: unknown
    readonly partials?: readonly unknown[]
    readonly shards?: unknown
    readonly shardCount?: unknown
  }
  isReady(): boolean
  on(event: string, listener: ClientListener): unknown
  off(event: string, listener: ClientListener): unknown
}

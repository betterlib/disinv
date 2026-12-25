type SnowflakeMap<Value> = ReadonlyMap<string, Value>

/** The parts of a discord.js `User` that disinv reads. */
export type UserLike = {
  readonly id: string
  readonly bot: boolean
}

/** The parts of a discord.js `GuildMember` that disinv reads. Works with v13 and v14. */
export type MemberLike = {
  readonly id: string
  readonly user: UserLike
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
    readonly cache: SnowflakeMap<Member>
    readonly me?: OwnMemberLike | null
  }
  readonly invites: {
    fetch(options: { cache: boolean }): Promise<ReadonlyMap<string, InviteLike>>
  }
  fetchVanityData(): Promise<VanityLike>
}

/** The parts of a discord.js `Client` that disinv reads. */
export type ClientLike<Member extends MemberLike = MemberLike> = {
  readonly guilds: { readonly cache: SnowflakeMap<GuildLike<Member>> }
  isReady(): boolean
}

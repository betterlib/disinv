import type { GuildLike } from './types'

const ADMINISTRATOR = 1n << 3n
const MANAGE_CHANNELS = 1n << 4n
const MANAGE_GUILD = 1n << 5n
const VIEW_AUDIT_LOG = 1n << 7n

/** Guild-wide permissions of the bot. Channel overwrites are not taken into account. */
export type OwnPermissions = {
  /** Needed to read invite use counts. */
  readonly manageGuild: boolean
  /** Needed to receive inviteCreate and inviteDelete. */
  readonly manageChannels: boolean
  /** Needed for `fetchAuditLogs`. */
  readonly viewAuditLog: boolean
}

/** Returns `null` while the bot's own member is not cached, which is not the same as a denial. */
export const readOwnPermissions = (
  guild: Pick<GuildLike, 'me' | 'members'>,
): OwnPermissions | null => {
  const ownMember = guild.members.me ?? guild.me
  if (!ownMember) return null

  // Flag names differ between v13 (MANAGE_GUILD) and v14 (ManageGuild), the bits do not.
  const bits = BigInt(ownMember.permissions.bitfield)
  const has = (flag: bigint) => (bits & (ADMINISTRATOR | flag)) !== 0n
  return {
    manageGuild: has(MANAGE_GUILD),
    manageChannels: has(MANAGE_CHANNELS),
    viewAuditLog: has(VIEW_AUDIT_LOG),
  }
}

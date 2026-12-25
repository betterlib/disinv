import type { GuildLike } from './types'

const ADMINISTRATOR = 1n << 3n
const MANAGE_GUILD = 1n << 5n

/**
 * Whether the bot can read invite use counts in the guild.
 * Returns `null` while the bot's own member is not cached, which is not the same as a denial.
 */
export const canManageGuild = (guild: Pick<GuildLike, 'me' | 'members'>) => {
  const ownMember = guild.members.me ?? guild.me
  if (!ownMember) return null

  // Flag names differ between v13 (MANAGE_GUILD) and v14 (ManageGuild), the bits do not.
  const bits = BigInt(ownMember.permissions.bitfield)
  return (bits & (ADMINISTRATOR | MANAGE_GUILD)) !== 0n
}

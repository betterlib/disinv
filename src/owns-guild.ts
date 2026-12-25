import type { ClientLike } from './types'

/**
 * Whether the guild belongs to a shard of this client. Work on all guilds of a shared store
 * must skip the others: opening their files would lock out the shard that writes to them.
 */
export const ownsGuild = ({ options }: Pick<ClientLike, 'options'>, guildId: string) => {
  const { shards, shardCount } = options
  // `"auto"` until the login, which means that one client runs every shard.
  if (!Array.isArray(shards) || typeof shardCount !== 'number') return true
  if (!/^\d+$/.test(guildId)) return true
  return shards.includes(Number((BigInt(guildId) >> 22n) % BigInt(shardCount)))
}

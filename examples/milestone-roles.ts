import type { Client } from 'discord.js'
import { InviteTracker } from 'disinv'
import { jsonlStore } from 'disinv/stores/jsonl'

const ROLE_BY_MILESTONE: Readonly<Record<number, string>> = {
  10: '111111111111111111',
  50: '222222222222222222',
}

/** Gives inviters a role at 10 and 50 invites. The bot needs Manage Roles for this. */
export const createRewardTracker = (client: Client) => {
  const tracker = new InviteTracker(client, {
    // Without a persistent store, milestones would fire again after a restart.
    storage: jsonlStore({ path: './invites.jsonl' }),
    milestones: Object.keys(ROLE_BY_MILESTONE).map(Number),
  })
  tracker.on('milestone', async (guildId, userId, milestone) => {
    const roleId = ROLE_BY_MILESTONE[milestone]
    const member = await client.guilds.cache.get(guildId)?.members.fetch(userId)
    if (roleId) await member?.roles.add(roleId)
  })
  // Rejections of the listener above arrive here as well, for example when the inviter has left.
  tracker.on('error', (error) => console.error(error))
  return tracker
}

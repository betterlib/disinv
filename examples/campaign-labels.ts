import type { TextChannel } from 'discord.js'
import type { InviteTracker } from 'disinv'

/** Creates an invite whose joins are counted for a campaign. */
export const createCampaignInvite = async (
  tracker: InviteTracker,
  channel: TextChannel,
  campaign: string,
) => {
  const invite = await channel.createInvite({ maxAge: 0, unique: true })
  await tracker.setLabel(channel.guildId, invite.code, campaign)
  return invite.url
}

export const describeCampaign = async (
  tracker: InviteTracker,
  guildId: string,
  campaign: string,
) => {
  const { regular, left, fake } = await tracker.fetchLabelStats(guildId, campaign)
  return `${campaign}: ${regular} members, ${left} left again, ${fake} fake`
}

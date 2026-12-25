import type { ChatInputCommandInteraction, Client } from 'discord.js'
import type { InviteTracker } from 'disinv'

const WEEK = 7 * 86_400_000

/** Answers a slash command with the inviters of the last seven days. */
export const showLeaderboard = async (
  tracker: InviteTracker,
  interaction: ChatInputCommandInteraction<'cached'>,
) => {
  const entries = await tracker.fetchLeaderboard(interaction.guildId, {
    limit: 10,
    since: Date.now() - WEEK,
  })
  const lines = entries.map(
    ({ userId, total, regular, left, fake }, index) =>
      `${index + 1}. <@${userId}>: ${total} (${regular} here, ${left} left, ${fake} fake)`,
  )
  await interaction.reply({
    content: lines.join('\n') || 'Nobody has invited anyone this week.',
    allowedMentions: { parse: [] },
  })
}

/** Prints how many members joined and left on each day of the last week. */
export const printActivity = async (tracker: InviteTracker, client: Client) => {
  for (const guildId of client.guilds.cache.keys()) {
    const days = await tracker.fetchActivity(guildId, {
      interval: 'day',
      since: Date.now() - WEEK,
      timeZone: 'Asia/Tokyo',
    })
    console.table(days)
  }
}

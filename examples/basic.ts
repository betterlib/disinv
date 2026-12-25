import { Client, GatewayIntentBits, Partials } from 'discord.js'
import { InviteTracker } from 'disinv'
import { jsonStore } from 'disinv/stores/json'

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildInvites,
  ],
  // Without this, discord.js does not report members who joined before the bot started and leave.
  partials: [Partials.GuildMember],
})

const tracker = new InviteTracker(client, { storage: jsonStore({ path: './invites.json' }) })

tracker.on('guildMemberAdd', (member, invite) => {
  switch (invite.type) {
    case 'normal':
      console.log(`${member.user.tag} was invited by ${invite.inviterId} with ${invite.code}`)
      break
    case 'vanity':
      console.log(`${member.user.tag} used the vanity URL`)
      break
    case 'bot':
      console.log(`${member.user.tag} is a bot`)
      break
    case 'ambiguous': {
      const codes = invite.candidates.map(({ code }) => code)
      console.log(`${member.user.tag} used one of ${codes.join(', ')}`)
      break
    }
    case 'permissions':
      console.log('The bot needs the Manage Guild permission')
      break
    case 'unknown':
      console.log(`Nobody knows how ${member.user.tag} joined`)
      break
  }
})
tracker.on('error', (error) => console.error(error))

await tracker.start()
await client.login(process.env.DISCORD_TOKEN)

process.once('SIGINT', async () => {
  await tracker.destroy()
  await client.destroy()
})

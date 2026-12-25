import { Client, GatewayIntentBits } from 'discord.js'
import { InviteTracker } from 'disinv'
import { sqliteStore } from 'disinv/stores/sqlite'

// The bot file that a ShardingManager starts once per shard. All shards share one database,
// and each of them only handles its own guilds.
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildInvites,
  ],
})

// Before Node.js 22.13, `jsonlStore({ directory: './invites' })` works as well,
// because every guild has a file of its own.
const tracker = new InviteTracker(client, { storage: sqliteStore({ path: './invites.db' }) })
tracker.on('error', (error) => console.error(error))

await tracker.start()
await client.login(process.env.DISCORD_TOKEN)

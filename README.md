# disinv

> Invite tracker for discord.js v13 and v14 with pluggable storage (JSON, JSONC, JSONL, CSV, SQLite)

[![npm](https://img.shields.io/npm/v/disinv)](https://www.npmjs.com/package/disinv)
[![GitHub Workflow Status](https://img.shields.io/github/actions/workflow/status/betterlib/disinv/ci.yml?branch=main)](https://github.com/betterlib/disinv/actions)
[![License](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue)](./LICENSE-MIT)
[![Node](https://img.shields.io/node/v/disinv)](https://www.npmjs.com/package/disinv)

disinv tells your bot which invite a new member used and who created it, and keeps statistics about it.

- **Works with discord.js v13 and v14.** The same code runs with both.
- **Does not guess.** When several invites could explain a join, disinv reports all candidates instead of crediting the wrong person.
- **Few requests.** Joins within 300 ms share one request for the invite list, and created or deleted invites need none.
- **Your choice of storage.** Memory, JSON, JSONC, JSONL, CSV, TSV, SQLite, your own database, or nothing at all.
- **Statistics.** Leaderboards, bonuses, milestones, campaign labels, and joins per day or week.
- **Light.** The only runtime dependency is `jsonc-parser`, and it is only loaded by the JSONC store and the CLI.

## Install

```sh
npm install disinv
```

disinv needs Node.js 20 or newer. The SQLite store needs Node.js 22.13 or newer.

## Quick start

```ts
import { Client, GatewayIntentBits, Partials } from 'discord.js'
import { InviteTracker } from 'disinv'
import { jsonStore } from 'disinv/stores/json'

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildInvites,
  ],
  partials: [Partials.GuildMember],
})

const tracker = new InviteTracker(client, {
  storage: jsonStore({ path: './invites.json' }),
})

tracker.on('guildMemberAdd', async (member, invite) => {
  if (!invite.inviterId) return
  const { total } = await tracker.fetchStats(member.guild.id, invite.inviterId)
  console.log(`${member.user.tag} was invited by ${invite.inviterId}, who has ${total} invites`)
})
tracker.on('error', (error) => console.error(error))

await tracker.start()
await client.login(process.env.DISCORD_TOKEN)
```

More examples are in [examples](./examples): [all kinds of joins](./examples/basic.ts), [leaderboard and activity](./examples/leaderboard.ts), [roles for milestones](./examples/milestone-roles.ts), [campaign labels](./examples/campaign-labels.ts), [sharding](./examples/sharding.ts), and stores for [Prisma](./examples/custom-stores/prisma.ts), [Drizzle ORM](./examples/custom-stores/drizzle.ts) and [Mongoose](./examples/custom-stores/mongoose.ts).

## Intents and permissions

1. Open your application in the [Discord Developer Portal](https://discord.com/developers/applications).
2. On the **Bot** page, turn on **Server Members Intent**. Without it, the login fails.
3. Pass the `Guilds`, `GuildMembers` and `GuildInvites` intents to the client.
4. Give the bot these permissions in each server:

| Permission | Needed for |
| --- | --- |
| Manage Server (Manage Guild) | Reading how often invites were used. Without it, every join is reported as `permissions`. |
| Manage Channels | Hearing about new and deleted invites at once. It must not be denied in the channels that have invites. Without it, joins with recent or single-use invites may stay unknown. |
| View Audit Log | Finding out who added a bot. Only with `fetchAuditLogs: true`. |

The `GuildMember` partial is recommended. Without it, discord.js does not report members who leave when they are not in its cache, for example because they joined before the bot started.

`await tracker.diagnose()` shows missing intents and permissions, and how many joins could be attributed.

## How a join is reported

The second argument of `guildMemberAdd` has `type`, `inviterId`, `code`, `label` and `candidates`.

| `type` | Meaning |
| --- | --- |
| `normal` | One invite explains the join. |
| `vanity` | The member used the vanity URL. There is no inviter. |
| `bot` | A bot was added. `inviterId` is only known with `fetchAuditLogs`. |
| `ambiguous` | Several invites could explain the join. They are in `candidates`. |
| `permissions` | The bot may not read the invites. |
| `unknown` | Nothing explains the join, for example right after the start or when a request failed. |

Discord does not say which invite a member used, so disinv compares the use counts before and after. If two members join at the same moment with two different invites, nobody can tell who used which. Both joins are then `ambiguous`, but each inviter still gets one invite, because that much is certain.

Discord sometimes sends the join event again for someone who is already a member. disinv ignores such events, so a welcome message in its `guildMemberAdd` is not sent twice. With `storage: false`, it can only recognize them for members who joined more than a day ago.

## Statistics

Every join of an inviter counts in exactly one of the first three numbers.

| Field | Meaning |
| --- | --- |
| `regular` | Members who are still in the server and are not fake. |
| `left` | Members who left and are not fake. |
| `fake` | Members whose account was younger than 7 days when they joined, or who left within 24 hours. |
| `bonus` | Sum of `addBonus` and `removeBonus`. Can be negative. |
| `unresolved` | Uses of ambiguous joins that may belong to a member who left, is fake or is not counted. |
| `total` | `regular + bonus`. |

By default, bots and members who use their own invite do not count, and a member who joins again only counts for the first inviter. On the leaderboard, ties go to whoever made their latest gain first.

| Method | Result |
| --- | --- |
| `fetchStats(guildId, userId, filter?)` | Numbers of one inviter. |
| `fetchLeaderboard(guildId, { limit, offset, since, until, label }?)` | Inviters by `total`. |
| `fetchInviter(guildId, memberId)` | How a member joined last. |
| `fetchInvitedMembers(guildId, userId)` | Members invited by a user. |
| `fetchInviteStats(guildId, code, filter?)` | Numbers of one invite code. |
| `fetchLabelStats(guildId, label, filter?)` | Numbers of a campaign label. |
| `fetchActivity(guildId, { interval, since, until, timeZone, ... })` | Joins and leaves per day or week. |
| `addBonus`, `removeBonus` | Changes the bonus and returns the new numbers. |
| `resetStats(guildId, userId?)` | Starts from zero again, for one inviter or the whole server. |
| `setLabel(guildId, code, label)`, `fetchLabels(guildId)` | Campaign labels of invite codes. |

## Options

All options are optional. Those in the first table can differ per server:

```ts
new InviteTracker(client, {
  countBots: true,
  guilds: { '123456789012345678': { enabled: false } }, // or (guildId) => settings
})
```

| Option | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Track this server. |
| `fetchVanity` | `true` | Read the vanity URL uses at the first sync and when no invite explains a join. |
| `fetchAuditLogs` | `false` | Look up who added a bot. |
| `countBots`, `countSelfInvites`, `countRejoins` | `false` | What counts in the statistics. |
| `fakeAccountAgeMs` | 7 days | Younger accounts are fake. `0` turns this off. |
| `fakeLeaveMs` | 24 hours | Members who leave sooner become fake. `0` turns this off. |
| `milestones` | `[]` | Totals that fire the `milestone` event once per inviter. |
| `retentionMs` | `0` (off) | Delete older records once a day. Statistics then only cover this period. |
| `deleteOnGuildDelete` | `false` | Delete the data of a server when the bot is removed from it. |

| Option | Default | Meaning |
| --- | --- | --- |
| `storage` | `'memory'` | A store, `'memory'`, or `false` to keep nothing. |
| `joinWindowMs` | `300` | How long to collect joins for one request. |
| `tombstoneMs` | 60 seconds | How long a deleted invite can still explain a join. |
| `resyncIntervalMs` | 30 minutes | Time between full comparisons with Discord, varied by 10%. `0` turns them off. |
| `syncConcurrency` | `3` | Servers synced at the same time. |

## Events

| Event | Arguments |
| --- | --- |
| `guildMemberAdd` | `member, invite` |
| `guildMemberRemove` | `member, invite`. `invite` is `null` when the join was not recorded. |
| `inviteCreate`, `inviteDelete` | `invite`, after disinv has updated its cache |
| `milestone` | `guildId, userId, milestone` |
| `clientReady` | `tracker`, when all servers have been synced once |
| `guildSync` | `guildId, result` |
| `error` | `error`. Without a listener, errors become process warnings and do not stop the bot. |

`InviteEvents` has the same names as constants. Call `await tracker.destroy()` before the process ends, so that everything is written.

## Storage

| Store | Good for | Not so good for | Several processes |
| --- | --- | --- | --- |
| `'memory'` | Trying things out | Anything that must survive a restart | No |
| `disinv/stores/json` | Small and medium bots | Large logs, because each change writes the whole file | No |
| `disinv/stores/jsonc` | Editing the data by hand, with comments | More than about 10,000 events | No |
| `disinv/stores/jsonl` | Busy servers on any Node.js version | Editing by hand | No |
| `disinv/stores/csv` | Looking at events in other tools (`dialect: 'tsv'` for tabs) | Saving from a spreadsheet, which rounds long IDs | No |
| `disinv/stores/sqlite` | Large bots, sharding, dashboards (Node.js 22.13 or newer) | Older Node.js versions, unless you pass a `better-sqlite3` database | Yes |

```ts
jsonStore({ path: './invites.json' }) // one file
jsonStore({ directory: './invites' }) // one file per server, also suitable for sharding
```

File stores lock their file, so a second bot cannot overwrite it by accident. JSON and JSONC collect changes for one second before they write, and a crash loses that second. Set `writeDelayMs: 0` to write at once. They also keep the previous version as `.bak` and use it when the file is damaged.

The JSONC store keeps your comments when it writes. If an event is removed, the comments directly above it and on its line are removed too.

### Your own database

Implement [`InviteStore`](./src/store.ts) and check it with the tests that disinv uses for its own stores:

```ts
import { createStoreTests } from 'disinv/testing'

for (const { name, run } of createStoreTests(() => ({ open: () => myStore() }))) {
  it(name, run)
}
```

`disinv/testing` also has `createFakeClient` to test your bot without Discord.

## Backups, tables and deletion

```ts
import { formatMembersTable, formatStatsTable } from 'disinv/stores/csv'

const backup = await tracker.exportData({ guildId }) // without guildId: all servers
await tracker.importData(backup) // adds what is missing, or { mode: 'replace' }

formatStatsTable(guildId, await tracker.fetchLeaderboard(guildId, { limit: Infinity }))
formatMembersTable(backup)

await tracker.deleteUserData(guildId, userId)
await tracker.deleteGuildData(guildId)
```

`parseStatsTable` and `parseMembersTable` turn tables into data for `importData`, for example to start with the numbers of another bot.

Deleted data is removed from the file and its backup, not just hidden. Copies that you made yourself are not touched. `deleteOnGuildDelete` cannot notice servers that removed the bot while it was offline, so use `deleteGuildData` for those.

## Command line

```sh
npx disinv convert --in invites.json --out invites.db
npx disinv inspect --in invites.db
npx disinv validate --in invites.jsonc
```

The input is never changed, and existing files are never overwritten. `npx disinv --help` lists all options.

## Similar names

disinv has nothing to do with `discord.js-invites` and `discordjs-invites`. Both were reported as malicious ([MAL-2024-2100](https://osv.dev/vulnerability/MAL-2024-2100), [MAL-2024-2104](https://osv.dev/vulnerability/MAL-2024-2104)) and are no longer on npm.

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](./CONTRIBUTING.md) for details.

## License

Licensed under either of [Apache License, Version 2.0](./LICENSE-APACHE) or [MIT license](./LICENSE-MIT) at your option.

import { EventEmitter } from 'node:events'
import type { BotAddEntry } from './audit-log'
import type { GuildLike, InviteLike, MemberLike, OwnMemberLike } from './types'

export { createStoreTests, type StoreTest, type StoreTestStorage } from './store-tests'

/** Which discord.js version a fake client imitates. */
export type FakeClientShape = 'v13' | 'v14'

const MANAGE_GUILD = 1n << 5n
const VIEW_AUDIT_LOG = 1n << 7n

/** Same message and code as the error of discord.js. */
const missingPermissions = () => Object.assign(new Error('Missing Permissions'), { code: 50013 })

type FakeInvite = { -readonly [Key in keyof InviteLike]: InviteLike[Key] }

/** How a simulated member enters the guild. */
export type JoinRoute = { readonly code: string } | 'vanity' | 'untracked'

const createFakeGuild = (client: EventEmitter, id: string, shape: FakeClientShape) => {
  const invites = new Map<string, FakeInvite>()
  const members = new Map<string, MemberLike>()
  const botAdditions = new Map<string, BotAddEntry>()
  const requests = { invites: 0, vanity: 0, auditLogs: 0 }
  let permissions = MANAGE_GUILD
  let vanity: { readonly code: string; readonly uses: number } | null = null

  const ownMember = (): OwnMemberLike => ({ permissions: { bitfield: permissions } })

  const guild: GuildLike = {
    id,
    get vanityURLCode() {
      return vanity?.code ?? null
    },
    get me() {
      return shape === 'v13' ? ownMember() : undefined
    },
    members: {
      cache: members,
      get me() {
        return shape === 'v14' ? ownMember() : undefined
      },
    },
    invites: {
      fetch: async () => {
        requests.invites += 1
        if ((permissions & (MANAGE_GUILD | VIEW_AUDIT_LOG)) === 0n) {
          throw missingPermissions()
        }
        const hasUses = (permissions & MANAGE_GUILD) !== 0n
        return new Map(
          [...invites].map(([code, invite]) => [
            code,
            hasUses ? { ...invite } : { ...invite, uses: null, maxUses: null },
          ]),
        )
      },
    },
    fetchVanityData: async () => {
      requests.vanity += 1
      if (!vanity) throw new Error('This guild has no vanity URL')
      return { ...vanity }
    },
    fetchAuditLogs: async () => {
      requests.auditLogs += 1
      if ((permissions & VIEW_AUDIT_LOG) === 0n) throw missingPermissions()
      return { entries: new Map(botAdditions) }
    },
  }

  const deleteInvite = (code: string) => {
    const invite = invites.get(code)
    if (!invite) throw new Error(`Unknown invite: ${code}`)
    invites.delete(code)
    // discord.js builds this invite from a payload that has the code but no counts.
    client.emit('inviteDelete', { ...invite, uses: null, maxUses: null, inviterId: null, guild })
  }

  const useInvite = (code: string) => {
    const invite = invites.get(code)
    if (!invite) throw new Error(`Unknown invite: ${code}`)
    invite.uses = (invite.uses ?? 0) + 1
    if (invite.maxUses && invite.uses >= invite.maxUses) deleteInvite(code)
  }

  return {
    guild,
    /** REST requests made so far. */
    requests,

    /** Creates an invite and emits `inviteCreate`. */
    createInvite: (
      invite: Pick<InviteLike, 'code'> &
        Partial<Pick<InviteLike, 'inviterId' | 'maxUses' | 'expiresTimestamp'>>,
    ) => {
      const created = { inviterId: null, maxUses: 0, expiresTimestamp: null, ...invite, uses: 0 }
      invites.set(created.code, created)
      client.emit('inviteCreate', { ...created, guild })
    },

    /** Deletes an invite and emits `inviteDelete`. */
    deleteInvite,

    /** Adds a member through `route` and emits `guildMemberAdd`. */
    join: (userId: string, route: JoinRoute) => {
      if (route === 'vanity') {
        if (!vanity) throw new Error('This guild has no vanity URL')
        vanity = { ...vanity, uses: vanity.uses + 1 }
      } else if (route !== 'untracked') {
        useInvite(route.code)
      }
      const member = {
        id: userId,
        user: { id: userId, bot: false },
        joinedTimestamp: Date.now(),
        guild,
      }
      members.set(userId, member)
      client.emit('guildMemberAdd', member)
      return member
    },

    /** Adds a bot, writes the audit log entry and emits `guildMemberAdd`. */
    addBot: (botId: string, executorId: string) => {
      botAdditions.set(botId, { targetId: botId, executorId, createdTimestamp: Date.now() })
      const bot = {
        id: botId,
        user: { id: botId, bot: true },
        joinedTimestamp: Date.now(),
        guild,
      }
      members.set(botId, bot)
      client.emit('guildMemberAdd', bot)
      return bot
    },

    /** Removes a member and emits `guildMemberRemove`. */
    leave: (userId: string) => {
      const member = members.get(userId)
      if (!member) throw new Error(`Unknown member: ${userId}`)
      members.delete(userId)
      client.emit('guildMemberRemove', member)
    },

    setVanity: (code: string | null, uses = 0) => {
      vanity = code === null ? null : { code, uses }
    },

    setPermissions: (bitfield: bigint) => {
      permissions = bitfield
    },
  }
}

/**
 * Creates an in-memory stand-in for a discord.js `Client`, without a token or network access.
 *
 * @example
 * const fake = createFakeClient({ shape: 'v14' })
 * const guild = fake.addGuild('1')
 * guild.createInvite({ code: 'abc', inviterId: '10' })
 * guild.join('20', { code: 'abc' })
 * guild.requests.invites // number of invite lists fetched so far
 */
export const createFakeClient = ({
  shape,
  ready = true,
}: {
  readonly shape: FakeClientShape
  /** Pass `false` to call `connect()` later. Default: `true`. */
  readonly ready?: boolean
}) => {
  const emitter = new EventEmitter()
  const guilds = new Map<string, GuildLike>()
  let isReady = ready
  const client = Object.assign(emitter, {
    guilds: { cache: guilds },
    options: shape === 'v13' ? { intents: 67 } : { intents: { bitfield: 67 } },
    isReady: () => isReady,
  })

  return {
    client,

    /** Becomes ready and emits the same events as the imitated version. */
    connect: () => {
      emitter.emit('shardReady', 0)
      isReady = true
      emitter.emit('ready', client)
      if (shape === 'v14') emitter.emit('clientReady', client)
    },

    /** Adds a guild and, once connected, emits `guildCreate`. */
    addGuild: (id: string) => {
      const fakeGuild = createFakeGuild(emitter, id, shape)
      guilds.set(id, fakeGuild.guild)
      if (isReady) emitter.emit('guildCreate', fakeGuild.guild)
      return fakeGuild
    },

    /** Removes a guild and emits `guildDelete`. */
    removeGuild: (id: string) => {
      const guild = guilds.get(id)
      if (!guild) throw new Error(`Unknown guild: ${id}`)
      guilds.delete(id)
      emitter.emit('guildDelete', guild)
    },
  }
}

import { EventEmitter } from 'node:events'
import type { GuildLike, InviteLike, MemberLike, OwnMemberLike } from './types'

/** Which discord.js version a fake client imitates. */
export type FakeClientShape = 'v13' | 'v14'

const MANAGE_GUILD = 1n << 5n
const VIEW_AUDIT_LOG = 1n << 7n

type FakeInvite = { -readonly [Key in keyof InviteLike]: InviteLike[Key] }

/** How a simulated member enters the guild. */
export type JoinRoute = { readonly code: string } | 'vanity' | 'untracked'

const createFakeGuild = (client: EventEmitter, id: string, shape: FakeClientShape) => {
  const invites = new Map<string, FakeInvite>()
  const members = new Map<string, MemberLike>()
  const requests = { invites: 0, vanity: 0 }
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
          throw new Error('Missing Permissions')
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
    join: (user: { readonly id: string; readonly bot?: boolean }, route: JoinRoute) => {
      if (route === 'vanity') {
        if (!vanity) throw new Error('This guild has no vanity URL')
        vanity = { ...vanity, uses: vanity.uses + 1 }
      } else if (route !== 'untracked') {
        useInvite(route.code)
      }
      const member = { id: user.id, user: { id: user.id, bot: user.bot ?? false }, guild }
      members.set(user.id, member)
      client.emit('guildMemberAdd', member)
      return member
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
 * guild.join({ id: '20' }, { code: 'abc' })
 * guild.requests.invites // number of invite lists fetched so far
 */
export const createFakeClient = ({ shape }: { readonly shape: FakeClientShape }) => {
  const emitter = new EventEmitter()
  const guilds = new Map<string, GuildLike>()
  const client = Object.assign(emitter, { guilds: { cache: guilds }, isReady: () => true })

  return {
    client,
    addGuild: (id: string) => {
      const fakeGuild = createFakeGuild(emitter, id, shape)
      guilds.set(id, fakeGuild.guild)
      return fakeGuild
    },
  }
}

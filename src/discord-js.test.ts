import { once } from 'node:events'
import {
  Client as ClientV14,
  type GuildMember as GuildMemberV14,
  Partials,
  PermissionFlagsBits,
  PermissionsBitField,
} from 'discord.js'
import {
  Client as ClientV13,
  type GuildMember as GuildMemberV13,
  Permissions,
} from 'discord-js-v13'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { readOwnPermissions } from './permissions'
import { InviteTracker } from './tracker'
import type { ClientLike, GuildLike, InviteLike } from './types'

it('accepts the real discord.js clients', () => {
  expectTypeOf<ClientV14>().toExtend<ClientLike>()
  expectTypeOf<ClientV13>().toExtend<ClientLike>()
})

const members = { cache: new Map() }
const none = { manageGuild: false, manageChannels: false, viewAuditLog: false }
const all = { manageGuild: true, manageChannels: true, viewAuditLog: true }

describe('readOwnPermissions', () => {
  it.each([
    ['ManageGuild', PermissionFlagsBits.ManageGuild, { ...none, manageGuild: true }],
    ['Administrator', PermissionFlagsBits.Administrator, all],
    ['ViewAuditLog', PermissionFlagsBits.ViewAuditLog, { ...none, viewAuditLog: true }],
    ['ManageChannels', PermissionFlagsBits.ManageChannels, { ...none, manageChannels: true }],
  ])('reads %s from a v14 member', (_, flag, expected) => {
    const me = { permissions: new PermissionsBitField(flag) }
    expect(readOwnPermissions({ members: { ...members, me } })).toEqual(expected)
  })

  it.each([
    ['MANAGE_GUILD', Permissions.FLAGS.MANAGE_GUILD, { ...none, manageGuild: true }],
    ['ADMINISTRATOR', Permissions.FLAGS.ADMINISTRATOR, all],
    ['VIEW_AUDIT_LOG', Permissions.FLAGS.VIEW_AUDIT_LOG, { ...none, viewAuditLog: true }],
    ['MANAGE_CHANNELS', Permissions.FLAGS.MANAGE_CHANNELS, { ...none, manageChannels: true }],
  ])('reads %s from a v13 guild', (_, flag, expected) => {
    const me = { permissions: new Permissions(flag) }
    expect(readOwnPermissions({ members, me })).toEqual(expected)
  })

  it('returns null when the own member is not cached', () => {
    expect(readOwnPermissions({ members, me: null })).toBeNull()
  })
})

describe('InviteTracker', () => {
  const options = { intents: [1, 2, 64] }

  it('infers the member type from the client', () => {
    const trackerV14 = new InviteTracker(new ClientV14(options), { storage: false })
    const trackerV13 = new InviteTracker(new ClientV13(options), { storage: false })
    trackerV14.on('guildMemberAdd', (member) => {
      expectTypeOf(member).toEqualTypeOf<GuildMemberV14>()
    })
    trackerV13.on('guildMemberAdd', (member) => {
      expectTypeOf(member).toEqualTypeOf<GuildMemberV13>()
    })
  })

  it.each([
    ['v13', () => new ClientV13({ intents: options.intents, partials: ['GUILD_MEMBER'] })],
    ['v14', () => new ClientV14({ ...options, partials: [Partials.GuildMember] })],
  ])('reads intents and partials of a %s client', async (_, createClient) => {
    const tracker = new InviteTracker(createClient() as ClientLike)
    expect(await tracker.diagnose()).toMatchObject({
      intents: { guilds: true, guildMembers: true, guildInvites: true },
      guildMemberPartial: true,
    })
  })

  /** Private parts of the clients that are needed to feed them gateway packets without a login. */
  type Internals = ClientLike & {
    user: unknown
    destroy(): unknown
    guilds: { _add(data: unknown): GuildLike }
    ws: { status: number; handlePacket(packet: unknown, shard: unknown): unknown }
  }

  it.each([
    ['v13', () => new ClientV13(options) as unknown as Internals],
    ['v14', () => new ClientV14(options) as unknown as Internals],
  ])('tracks gateway packets of a real %s client', async (_, createClient) => {
    const client = createClient()
    client.user = { id: '99' }
    client.ws.status = 0
    const receive = (t: string, d: object) =>
      client.ws.handlePacket({ t, d: { guild_id: '1', ...d } }, { id: 0, status: 0 })
    const guild = client.guilds._add({
      id: '1',
      roles: [{ id: '1', permissions: String(1n << 5n) }],
      channels: [{ id: '7', type: 0 }],
      members: [{ user: { id: '99' }, roles: [] }],
      features: [],
    })
    const list: InviteLike[] = []
    vi.spyOn(guild.invites, 'fetch').mockImplementation(
      async () => new Map(list.map((invite) => [invite.code, invite])),
    )

    const tracker = new InviteTracker(client, { joinWindowMs: 0 })
    tracker.on('error', (error) => expect.fail(String(error)))
    await tracker.start()
    await once(tracker, 'clientReady')

    const invite = { channel_id: '7', code: 'once', max_uses: 1, uses: 0 }
    receive('INVITE_CREATE', { ...invite, inviter: { id: '10', username: 'inviter' } })
    receive('INVITE_DELETE', { channel_id: '7', code: 'once' })
    const joined = once(tracker, 'guildMemberAdd')
    const user = { id: '20', username: 'member' }
    const joinPacket = { user, roles: [], joined_at: new Date().toISOString() }
    receive('GUILD_MEMBER_ADD', joinPacket)
    expect(await joined).toMatchObject([
      { id: '20' },
      { type: 'normal', code: 'once', inviterId: '10' },
    ])

    const joinedAgain = vi.fn()
    tracker.on('guildMemberAdd', joinedAgain)
    receive('GUILD_MEMBER_ADD', joinPacket)
    const left = once(tracker, 'guildMemberRemove')
    receive('GUILD_MEMBER_REMOVE', { user })
    expect(await left).toMatchObject([{ id: '20' }, { code: 'once' }])
    expect(joinedAgain).not.toHaveBeenCalled()
    await tracker.destroy()
    await client.destroy()
  })
})

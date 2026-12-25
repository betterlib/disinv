import type { Client as ClientV14 } from 'discord.js'
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js'
import type { Client as ClientV13, GuildMember as GuildMemberV13 } from 'discord-js-v13'
import { Permissions } from 'discord-js-v13'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { canManageGuild } from './permissions'
import type { ClientLike } from './types'

it('accepts the real discord.js clients', () => {
  expectTypeOf<ClientV14>().toExtend<ClientLike>()
  expectTypeOf<ClientV13>().toExtend<ClientLike<GuildMemberV13>>()
})

const members = { cache: new Map() }

describe('canManageGuild', () => {
  it.each([
    ['ManageGuild', PermissionFlagsBits.ManageGuild, true],
    ['Administrator', PermissionFlagsBits.Administrator, true],
    ['ViewAuditLog', PermissionFlagsBits.ViewAuditLog, false],
  ])('reads %s from a v14 member', (_, flag, expected) => {
    const me = { permissions: new PermissionsBitField(flag) }
    expect(canManageGuild({ members: { ...members, me } })).toBe(expected)
  })

  it.each([
    ['MANAGE_GUILD', Permissions.FLAGS.MANAGE_GUILD, true],
    ['ADMINISTRATOR', Permissions.FLAGS.ADMINISTRATOR, true],
    ['VIEW_AUDIT_LOG', Permissions.FLAGS.VIEW_AUDIT_LOG, false],
  ])('reads %s from a v13 guild', (_, flag, expected) => {
    expect(canManageGuild({ members, me: { permissions: new Permissions(flag) } })).toBe(expected)
  })

  it('returns null when the own member is not cached', () => {
    expect(canManageGuild({ members, me: null })).toBeNull()
  })
})

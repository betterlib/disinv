import { describe, expect, it } from 'vitest'
import { attributeJoins, countUnexplainedJoins, type InviteObservation } from './attribution'
import { createInviteCache, readInviteList, toCachedInvite } from './cache'
import { canManageGuild } from './permissions'
import { createFakeClient } from './testing'
import type { InviteLike } from './types'

/** Runs the engine against a fake guild the way the tracker does, but without timers. */
const createEngine = async (shape: 'v13' | 'v14') => {
  const { client, addGuild } = createFakeClient({ shape })
  const fake = addGuild('1')
  const { guild } = fake
  const cache = createInviteCache({ tombstoneMs: 1000 })
  client.on('inviteCreate', (invite: InviteLike) => cache.add(toCachedInvite(invite), 0))
  client.on('inviteDelete', (invite: InviteLike) => cache.remove(invite.code, 0))

  const observe = async (joins: number): Promise<InviteObservation> => {
    if (!canManageGuild(guild)) return { status: 'permissions' }
    const list = readInviteList((await guild.invites.fetch({ cache: false })).values())
    if (!list) return { status: 'permissions' }
    const deltas = cache.sync(list, { requestedAt: 0, receivedAt: 0 })
    if (!deltas) return { status: 'unknown' }
    const unexplained = countUnexplainedJoins(joins, deltas)
    if (unexplained === 0) return { status: 'compared', deltas, exhausted: [], vanity: 'none' }

    const code = guild.vanityURLCode
    const uses = code && cache.syncVanity({ code, uses: (await guild.fetchVanityData()).uses })
    const vanity = code === null ? 'none' : typeof uses === 'number' ? { code, uses } : 'unverified'
    return { status: 'compared', deltas, exhausted: cache.exhaustedBy(unexplained, 0), vanity }
  }

  const resolve = async (joins: number) => {
    const result = attributeJoins(joins, await observe(joins), () => null)
    cache.forget(result.usedCodes)
    return result.attribution
  }

  await observe(0)
  return { ...fake, resolve }
}

describe.each(['v13', 'v14'] as const)('with a %s client', (shape) => {
  it('attributes consecutive joins to the invites that were used', async () => {
    const guild = await createEngine(shape)
    guild.createInvite({ code: 'a', inviterId: '10' })
    guild.createInvite({ code: 'b', inviterId: '11' })

    guild.join({ id: '20' }, { code: 'a' })
    expect(await guild.resolve(1)).toMatchObject({ type: 'normal', code: 'a', inviterId: '10' })
    guild.join({ id: '21' }, { code: 'b' })
    expect(await guild.resolve(1)).toMatchObject({ type: 'normal', code: 'b', inviterId: '11' })
  })

  it('fetches one invite list for a burst and none for new invites', async () => {
    const guild = await createEngine(shape)
    guild.createInvite({ code: 'a', inviterId: '10' })
    expect(guild.requests).toEqual({ invites: 1, vanity: 0 })

    for (const id of ['20', '21', '22']) guild.join({ id }, { code: 'a' })
    expect(await guild.resolve(3)).toMatchObject({ type: 'normal', code: 'a' })
    expect(guild.requests).toEqual({ invites: 2, vanity: 0 })
  })

  it('attributes a consumed single-use invite only once', async () => {
    const guild = await createEngine(shape)
    guild.createInvite({ code: 'once', inviterId: '10', maxUses: 1 })
    guild.join({ id: '20' }, { code: 'once' })
    expect(await guild.resolve(1)).toMatchObject({ type: 'normal', code: 'once', inviterId: '10' })
    guild.join({ id: '21' }, 'untracked')
    expect(await guild.resolve(1)).toMatchObject({ type: 'unknown', inviterId: null })
  })

  it('recognizes the vanity URL once its uses are known', async () => {
    const guild = await createEngine(shape)
    guild.setVanity('cool', 5)
    guild.join({ id: '20' }, 'untracked')
    await guild.resolve(1)
    guild.join({ id: '21' }, 'vanity')
    expect(await guild.resolve(1)).toMatchObject({ type: 'vanity', code: 'cool', inviterId: null })
  })

  it.each([
    ['no permission', 0n],
    ['only View Audit Log', 1n << 7n],
  ])('reports permissions with %s', async (_, bitfield) => {
    const guild = await createEngine(shape)
    guild.setPermissions(bitfield)
    guild.join({ id: '20' }, 'untracked')
    expect(await guild.resolve(1)).toMatchObject({ type: 'permissions' })
  })
})

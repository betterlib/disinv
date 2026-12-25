import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { Attribution } from './attribution'
import {
  DiscordRequestError,
  StorageDisabledError,
  StoreError,
  TrackerDestroyedError,
  UnknownGuildError,
  UnsupportedByStoreError,
} from './errors'
import { InviteEvents } from './events'
import type { InviteTrackerOptions, StorageOption } from './options'
import type { InviteStore } from './store'
import { memoryStore } from './stores/memory'
import { createFakeClient, type FakeClientShape } from './testing'
import { InviteTracker } from './tracker'
import type { MemberLike } from './types'

const NOW = Date.UTC(2026, 0, 1)
const WINDOW = 300
const DAY = 86_400_000

/** User IDs of accounts that are old enough not to be fake. */
const [INVITER, OTHER_INVITER, ANN, BEN, CAT] = ['10', '11', '20', '21', '22'] as const

const createYoungUserId = (ageMs: number) =>
  String((BigInt(NOW - ageMs) - 1_420_070_400_000n) << 22n)

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
})
afterEach(() => {
  vi.useRealTimers()
})

const settle = () => vi.advanceTimersByTimeAsync(WINDOW)

const setUp = async <Storage extends StorageOption = 'memory'>(
  options: InviteTrackerOptions<Storage> = {},
  shape: FakeClientShape = 'v14',
) => {
  const fake = createFakeClient({ shape })
  const guild = fake.addGuild('1')
  guild.createInvite({ code: 'a', inviterId: INVITER })
  guild.createInvite({ code: 'b', inviterId: OTHER_INVITER })
  const tracker = new InviteTracker(fake.client, options)
  const joins: [string, Attribution][] = []
  const leaves: [string, Attribution | null][] = []
  const errors: unknown[] = []
  tracker.on('guildMemberAdd', (member, invite) => joins.push([member.id, invite]))
  tracker.on('guildMemberRemove', (member, invite) => leaves.push([member.id, invite]))
  tracker.on('error', (error) => errors.push(error))
  await tracker.start()
  await vi.advanceTimersByTimeAsync(0)
  return { ...fake, guild, tracker, joins, leaves, errors }
}

const createDeferred = () => {
  let resolve = () => {}
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

describe.each(['v13', 'v14'] as const)('with a %s client', (shape) => {
  it('attributes joins, counts them and follows the member until they leave', async () => {
    const { guild, tracker, joins, leaves, errors } = await setUp({}, shape)
    guild.join(ANN, { code: 'a' })
    await settle()
    guild.join(BEN, { code: 'b' })
    await settle()
    expect(joins).toMatchObject([
      [ANN, { type: 'normal', code: 'a', inviterId: INVITER }],
      [BEN, { type: 'normal', code: 'b', inviterId: OTHER_INVITER }],
    ])
    expect(await tracker.fetchInviter('1', ANN)).toMatchObject({
      joinedAt: NOW,
      left: false,
      invite: { inviterId: INVITER },
    })

    vi.setSystemTime(NOW + 2 * DAY)
    guild.leave(ANN)
    await settle()
    expect(leaves).toMatchObject([[ANN, { type: 'normal', inviterId: INVITER }]])
    expect(await tracker.fetchStats('1', INVITER)).toMatchObject({ regular: 0, left: 1, total: 0 })
    expect(await tracker.fetchInvitedMembers('1', INVITER)).toEqual([
      { userId: ANN, joinedAt: NOW, status: 'left', inviteCode: 'a' },
    ])
    expect(errors).toEqual([])
  })

  it('fetches one list for a burst and none when invites change', async () => {
    const { guild, joins } = await setUp({}, shape)
    const before = guild.requests.invites
    guild.createInvite({ code: 'c' })
    guild.deleteInvite('c')
    await settle()
    expect(guild.requests.invites).toBe(before)

    for (const id of [ANN, BEN, CAT]) guild.join(id, { code: 'a' })
    await settle()
    expect(joins.map(([, { code }]) => code)).toEqual(['a', 'a', 'a'])
    expect(guild.requests).toEqual({ invites: before + 1, vanity: 0, auditLogs: 0 })
  })

  it('attributes a consumed single-use invite only once', async () => {
    const { guild, joins } = await setUp({}, shape)
    guild.createInvite({ code: 'once', inviterId: INVITER, maxUses: 1 })
    guild.join(ANN, { code: 'once' })
    await settle()
    guild.join(BEN, 'untracked')
    await settle()
    expect(joins).toMatchObject([
      [ANN, { type: 'normal', code: 'once', inviterId: INVITER }],
      [BEN, { type: 'unknown', inviterId: null }],
    ])
  })

  it('starts syncing once the client becomes ready', async () => {
    const fake = createFakeClient({ shape, ready: false })
    const guild = fake.addGuild('1')
    const tracker = new InviteTracker(fake.client)
    const onReady = vi.fn()
    tracker.on('clientReady', onReady)
    await tracker.start()
    await vi.advanceTimersByTimeAsync(1000)
    expect(guild.requests.invites).toBe(0)

    fake.connect()
    await vi.advanceTimersByTimeAsync(0)
    expect(guild.requests.invites).toBe(1)
    expect(onReady).toHaveBeenCalledExactlyOnceWith(tracker)
  })
})

describe('timing of joins', () => {
  /** Holds the next invite list back until `respond` is called. */
  const holdNextList = (guild: Awaited<ReturnType<typeof setUp>>['guild']) => {
    const { promise, resolve } = createDeferred()
    const fetchNow = guild.guild.invites.fetch
    vi.spyOn(guild.guild.invites, 'fetch').mockImplementationOnce(async (options) => {
      await promise
      return fetchNow(options)
    })
    return resolve
  }

  it('includes a member who joined while the list was in flight and is counted by it', async () => {
    const { guild, joins } = await setUp()
    const respond = holdNextList(guild)
    guild.join(ANN, { code: 'a' })
    await settle()
    guild.join(BEN, { code: 'a' })
    respond()
    await settle()
    expect(joins).toMatchObject([
      [ANN, { type: 'normal', code: 'a' }],
      [BEN, { type: 'normal', code: 'a' }],
    ])
  })

  it('leaves a member for the next list when the current one does not count them', async () => {
    const { guild, joins } = await setUp()
    guild.join(ANN, { code: 'a' })
    const listBeforeBen = await guild.guild.invites.fetch({ cache: false })
    const { promise, resolve } = createDeferred()
    vi.spyOn(guild.guild.invites, 'fetch').mockImplementationOnce(async () => {
      await promise
      return listBeforeBen
    })
    await settle()
    guild.join(BEN, { code: 'b' })
    resolve()
    await settle()
    expect(joins).toMatchObject([
      [ANN, { type: 'normal', code: 'a' }],
      [BEN, { type: 'normal', code: 'b' }],
    ])
  })

  it('does not lose a join that a resync counted before the event arrived', async () => {
    const { client, guild, tracker, joins } = await setUp()
    const emit = vi.spyOn(client, 'emit').mockReturnValueOnce(true)
    const member = guild.join(ANN, { code: 'a' })
    emit.mockRestore()
    await tracker.syncGuild('1')
    client.emit('guildMemberAdd', member)
    await settle()
    expect(joins).toMatchObject([[ANN, { type: 'normal', code: 'a' }]])
  })

  it('announces the join before the leave of a member who leaves at once', async () => {
    const { guild, tracker, joins, leaves } = await setUp()
    guild.join(ANN, { code: 'a' })
    guild.leave(ANN)
    await settle()
    expect(joins).toHaveLength(1)
    expect(leaves).toMatchObject([[ANN, { type: 'normal', code: 'a' }]])
    expect(await tracker.fetchStats('1', INVITER)).toMatchObject({ fake: 1, left: 0, regular: 0 })
  })
})

// Discord documents that GUILD_MEMBER_ADD may also be sent for users who are already members.
describe('repeated join events', () => {
  it('ignores the event of a member whose join was recorded', async () => {
    const { client, guild, tracker, joins } = await setUp()
    const ann = guild.join(ANN, { code: 'a' })
    await settle()
    const before = guild.requests.invites
    await vi.advanceTimersByTimeAsync(60_000)
    client.emit('guildMemberAdd', ann)
    await settle()
    expect(joins).toHaveLength(1)
    expect(guild.requests.invites).toBe(before)
    expect(await tracker.fetchStats('1', INVITER)).toMatchObject({ regular: 1, left: 0 })
  })

  it('ignores an event that is repeated before the join was recorded', async () => {
    const { client, guild, joins } = await setUp()
    client.emit('guildMemberAdd', guild.join(ANN, { code: 'a' }))
    await settle()
    expect(joins).toMatchObject([[ANN, { type: 'normal', code: 'a' }]])
  })

  it('still attributes a new member who arrives together with a repeated event', async () => {
    const { client, guild, joins } = await setUp()
    const ann = guild.join(ANN, { code: 'a' })
    await settle()
    client.emit('guildMemberAdd', ann)
    guild.join(BEN, { code: 'b' })
    await settle()
    expect(joins.slice(1)).toMatchObject([[BEN, { type: 'normal', code: 'b' }]])
  })

  it.each([
    [DAY, 1],
    [DAY + 1, 0],
  ])('announces an unrecorded member who joined %i ms ago %i times', async (age, times) => {
    const { client, guild, joins } = await setUp({ storage: false })
    const ann = guild.join(ANN, 'untracked')
    await settle()
    joins.length = 0
    client.emit('guildMemberAdd', { ...ann, joinedTimestamp: Date.now() - age })
    await settle()
    expect(joins).toHaveLength(times)
  })

  it('recognizes a repeated event when the local clock is slightly behind', async () => {
    const { client, guild, joins } = await setUp()
    const ann = { ...guild.join(CAT, { code: 'a' }), id: ANN, joinedTimestamp: NOW + 5000 }
    await settle()
    joins.length = 0
    client.emit('guildMemberAdd', ann)
    await settle()
    client.emit('guildMemberAdd', ann)
    await settle()
    expect(joins).toHaveLength(1)
  })

  it('ignores a repeated event that a resync picks up', async () => {
    const { client, guild, tracker, joins } = await setUp()
    const ann = guild.join(ANN, { code: 'a' })
    await settle()
    client.emit('guildMemberAdd', ann)
    await tracker.syncGuild('1')
    expect(joins).toHaveLength(1)
  })

  it('ignores a repeated event of a bot', async () => {
    const { client, guild, joins } = await setUp()
    const bot = guild.addBot('30', INVITER)
    await settle()
    client.emit('guildMemberAdd', bot)
    await settle()
    expect(joins).toHaveLength(1)
  })

  it('accepts a member who joined again, even when the leave was missed', async () => {
    const { guild, joins } = await setUp()
    guild.join(ANN, { code: 'a' })
    await settle()
    await vi.advanceTimersByTimeAsync(60_000)
    guild.join(ANN, { code: 'b' })
    await settle()
    expect(joins).toMatchObject([
      [ANN, { code: 'a' }],
      [ANN, { code: 'b' }],
    ])
  })

  it('accepts a member who left and joined again at once', async () => {
    const { guild, joins } = await setUp()
    guild.join(ANN, { code: 'a' })
    await settle()
    guild.leave(ANN)
    guild.join(ANN, { code: 'b' })
    await settle()
    expect(joins).toHaveLength(2)
  })

  // v13 turns a missing time into 0 instead of null.
  it.each([null, 0])('accepts a join time of %s', async (joinedTimestamp) => {
    const { client, guild, joins } = await setUp()
    const ann = guild.join(ANN, { code: 'a' })
    await settle()
    client.emit('guildMemberAdd', { ...ann, id: BEN, joinedTimestamp })
    await settle()
    expect(joins).toHaveLength(2)
  })
})

describe('fake members', () => {
  it('uses the account age at the time of the join', async () => {
    const { guild, tracker } = await setUp({ fakeAccountAgeMs: DAY })
    guild.join(createYoungUserId(DAY - WINDOW), { code: 'a' })
    guild.join(createYoungUserId(DAY), { code: 'a' })
    await settle()
    expect(await tracker.fetchStats('1', INVITER)).toMatchObject({ fake: 1, regular: 1 })
  })

  it.each([
    [DAY - 1, { fake: 1, left: 0 }],
    [DAY, { fake: 0, left: 1 }],
  ])('classifies a member who leaves after %i ms', async (stay, expected) => {
    const { guild, tracker } = await setUp({ fakeLeaveMs: DAY })
    guild.join(ANN, { code: 'a' })
    await settle()
    vi.setSystemTime(NOW + stay)
    guild.leave(ANN)
    await settle()
    expect(await tracker.fetchStats('1', INVITER)).toMatchObject(expected)
  })

  it('is disabled by 0', async () => {
    const { guild, tracker } = await setUp({ fakeAccountAgeMs: 0, fakeLeaveMs: 0 })
    const youngUser = createYoungUserId(0)
    guild.join(youngUser, { code: 'a' })
    guild.leave(youngUser)
    await settle()
    expect(await tracker.fetchStats('1', INVITER)).toMatchObject({ fake: 0, left: 1 })
  })
})

describe('vanity URL', () => {
  const setUpVanity = async (options: InviteTrackerOptions = {}) => {
    const fake = createFakeClient({ shape: 'v14' })
    const guild = fake.addGuild('1')
    guild.setVanity('cool', 5)
    const tracker = new InviteTracker(fake.client, { ...options, storage: 'memory' })
    const joins: Attribution[] = []
    tracker.on('guildMemberAdd', (_, invite) => joins.push(invite))
    await tracker.start()
    await vi.advanceTimersByTimeAsync(0)
    return { guild, joins }
  }

  it('recognizes the first vanity join after a start', async () => {
    const { guild, joins } = await setUpVanity()
    guild.join(ANN, 'vanity')
    await settle()
    expect(joins).toMatchObject([{ type: 'vanity', code: 'cool', inviterId: null }])
  })

  it('reads vanity uses only at the first sync and when no invite explains a join', async () => {
    const { guild } = await setUpVanity()
    expect(guild.requests.vanity).toBe(1)
    guild.createInvite({ code: 'a' })
    guild.join(ANN, { code: 'a' })
    await settle()
    expect(guild.requests.vanity).toBe(1)
    guild.join(BEN, 'untracked')
    await settle()
    expect(guild.requests.vanity).toBe(2)
  })

  it('never reads vanity uses when fetchVanity is false', async () => {
    const { guild, joins } = await setUpVanity({ fetchVanity: false })
    guild.join(ANN, 'vanity')
    await settle()
    expect(guild.requests.vanity).toBe(0)
    expect(joins).toMatchObject([{ type: 'unknown' }])
  })
})

describe('bots', () => {
  it('names who added a bot only with fetchAuditLogs, and never fetches the invites', async () => {
    const results = []
    for (const fetchAuditLogs of [false, true]) {
      const { guild, joins } = await setUp({ fetchAuditLogs })
      guild.setPermissions((1n << 5n) | (1n << 7n))
      const { invites } = guild.requests
      guild.addBot('30', INVITER)
      await settle()
      expect(guild.requests.invites).toBe(invites)
      results.push(joins[0]?.[1])
    }
    expect(results).toMatchObject([
      { type: 'bot', inviterId: null },
      { type: 'bot', inviterId: INVITER },
    ])
  })

  it('still reports the bot when the audit log cannot be read', async () => {
    const { guild, joins, errors } = await setUp({ fetchAuditLogs: true })
    guild.addBot('30', INVITER)
    await settle()
    expect(joins).toMatchObject([['30', { type: 'bot', inviterId: null }]])
    expect(errors).toEqual([expect.any(DiscordRequestError)])
  })
})

describe('permissions and failures', () => {
  it('reports missing permissions without an error and recovers by itself', async () => {
    const { guild, tracker, joins, errors } = await setUp()
    guild.setPermissions(0n)
    expect(await tracker.syncGuild('1')).toMatchObject({ status: 'permissions' })
    guild.join(ANN, { code: 'a' })
    await settle()
    guild.setPermissions(1n << 5n)
    await tracker.syncGuild('1')
    // The uses from the time without permissions belong to ANN, not to BEN.
    await vi.advanceTimersByTimeAsync(5001)
    guild.join(BEN, { code: 'b' })
    await settle()
    expect(joins).toMatchObject([
      [ANN, { type: 'permissions' }],
      [BEN, { type: 'normal', code: 'b' }],
    ])
    expect(errors).toEqual([])
  })

  it.each([
    ['the list has no use counts', { bitfield: 1n << 7n, rejection: null }],
    ['Discord refuses the request', { bitfield: 1n << 5n, rejection: { code: 50013 } }],
  ])('reports permissions when %s', async (_, { bitfield, rejection }) => {
    const { guild, joins, errors } = await setUp()
    // The own member is not cached, so only the response can reveal the missing permission.
    vi.spyOn(guild.guild.members, 'me', 'get').mockReturnValue(null)
    guild.setPermissions(bitfield)
    if (rejection) {
      const error = Object.assign(new Error('Missing Permissions'), rejection)
      vi.spyOn(guild.guild.invites, 'fetch').mockRejectedValueOnce(error)
    }
    guild.join(ANN, { code: 'a' })
    await settle()
    expect(joins).toMatchObject([[ANN, { type: 'permissions' }]])
    expect(errors).toEqual([])
  })

  it('announces the member as unknown when the request fails', async () => {
    const { guild, joins, errors } = await setUp()
    const cause = new Error('503')
    vi.spyOn(guild.guild.invites, 'fetch').mockRejectedValueOnce(cause)
    guild.join(ANN, { code: 'a' })
    await settle()
    expect(joins).toMatchObject([[ANN, { type: 'unknown' }]])
    expect(errors).toEqual([expect.objectContaining({ name: 'DiscordRequestError', cause })])
  })

  it('turns errors into warnings when nobody listens', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const { guild, tracker } = await setUp()
    tracker.removeAllListeners('error')
    vi.spyOn(guild.guild.invites, 'fetch').mockRejectedValueOnce(new Error('503'))
    guild.join(ANN, { code: 'a' })
    await settle()
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.any(DiscordRequestError))
    warn.mockRestore()
  })

  it('reports throwing and rejecting listeners and still announces the other members', async () => {
    const { guild, tracker, joins, errors } = await setUp()
    const [thrown, rejected] = [new Error('thrown'), new Error('rejected')]
    tracker.prependOnceListener('guildMemberAdd', () => {
      throw thrown
    })
    tracker.on('guildMemberAdd', async (member) => {
      if (member.id === BEN) throw rejected
    })
    guild.join(ANN, { code: 'a' })
    guild.join(BEN, { code: 'a' })
    await settle()
    expect(joins.map(([id]) => id)).toEqual([BEN])
    expect(errors).toEqual([thrown, rejected])
  })
})

describe('store failures', () => {
  it('keeps counting, reports the error and retries later', async () => {
    const store = memoryStore()
    const append = vi.spyOn(store, 'append').mockRejectedValueOnce(new Error('disk full'))
    const { guild, tracker, joins, errors } = await setUp({ storage: store })
    guild.join(ANN, { code: 'a' })
    await settle()
    expect(joins).toHaveLength(1)
    expect(errors).toEqual([expect.any(StoreError)])
    expect((await tracker.fetchStats('1', INVITER)).regular).toBe(1)

    guild.join(BEN, { code: 'a' })
    await settle()
    expect(append).toHaveBeenCalledTimes(2)
    expect((await store.load('1', null)).records).toHaveLength(2)
    expect((await tracker.fetchStats('1', INVITER)).regular).toBe(2)
  })

  it('saves records that arrive while an earlier write is running', async () => {
    const store = memoryStore()
    const { promise, resolve } = createDeferred()
    const { append } = store
    vi.spyOn(store, 'append').mockImplementationOnce(async (records) => {
      await promise
      return append(records)
    })
    const { tracker } = await setUp({ storage: store })
    const first = tracker.addBonus('1', INVITER, 1)
    await vi.advanceTimersByTimeAsync(0)
    const second = tracker.addBonus('1', INVITER, 2)
    resolve()
    await Promise.all([first, second])
    expect((await store.load('1', null)).records).toMatchObject([{ amount: 1 }, { amount: 2 }])
  })

  it('rejects destroy when records would be lost, but still closes the store', async () => {
    const store = memoryStore()
    vi.spyOn(store, 'append').mockRejectedValue(new Error('disk full'))
    const close = vi.spyOn(store, 'close')
    const { guild, tracker } = await setUp({ storage: store })
    guild.join(ANN, { code: 'a' })
    await settle()
    await expect(tracker.destroy()).rejects.toThrow(StoreError)
    expect(close).toHaveBeenCalledOnce()
  })
})

describe('statistics', () => {
  it('adds, removes and resets bonuses', async () => {
    const { tracker } = await setUp()
    expect((await tracker.addBonus('1', INVITER, 5)).total).toBe(5)
    expect((await tracker.removeBonus('1', INVITER, 7)).total).toBe(-2)
    await tracker.resetStats('1', INVITER)
    expect((await tracker.fetchStats('1', INVITER)).total).toBe(0)
    await expect(tracker.addBonus('1', INVITER, -1)).rejects.toThrow(RangeError)
    await expect(tracker.addBonus('1', INVITER, 0.5)).rejects.toThrow(RangeError)
  })

  it('pages and filters the leaderboard', async () => {
    const { tracker } = await setUp()
    for (const [index, userId] of ['1', '2', '3'].entries()) {
      vi.setSystemTime(NOW + index)
      await tracker.addBonus('1', userId, index + 1)
    }
    const idsOf = async (options: Parameters<typeof tracker.fetchLeaderboard>[1]) =>
      (await tracker.fetchLeaderboard('1', options)).map(({ userId }) => userId)
    expect(await idsOf({ limit: 2 })).toEqual(['3', '2'])
    expect(await idsOf({ limit: 2, offset: 2 })).toEqual(['1'])
    expect(await idsOf({ until: NOW + 1 })).toEqual(['1'])
  })

  it('counts by invite code', async () => {
    const { guild, tracker } = await setUp()
    guild.join(ANN, { code: 'a' })
    await settle()
    expect((await tracker.fetchInviteStats('1', 'a')).regular).toBe(1)
    expect((await tracker.fetchInviteStats('1', 'b')).regular).toBe(0)
  })
})

describe('guild settings', () => {
  it.each([
    ['an object', { '2': { enabled: false } }],
    ['a function', (guildId: string) => (guildId === '2' ? { enabled: false } : undefined)],
  ])('takes overrides from %s and keeps guilds apart', async (_, guilds) => {
    const { addGuild, guild, tracker, joins } = await setUp({ guilds })
    const disabled = addGuild('2')
    disabled.createInvite({ code: 'z', inviterId: INVITER })
    guild.join(ANN, { code: 'a' })
    disabled.join(BEN, { code: 'z' })
    await settle()
    expect(joins.map(([id]) => id)).toEqual([ANN])
    expect(disabled.requests.invites).toBe(0)
    expect(await tracker.syncGuild('2')).toEqual({ status: 'disabled', invites: 0 })
    expect((await tracker.fetchStats('2', INVITER)).total).toBe(0)
  })

  it('applies counting rules per guild', async () => {
    const guilds = { '1': { countSelfInvites: true } }
    const { addGuild, guild, tracker } = await setUp({ guilds })
    const other = addGuild('2')
    other.createInvite({ code: 'z', inviterId: INVITER })
    await vi.advanceTimersByTimeAsync(0)
    guild.join(INVITER, { code: 'a' })
    other.join(INVITER, { code: 'z' })
    await settle()
    expect((await tracker.fetchStats('1', INVITER)).regular).toBe(1)
    expect((await tracker.fetchStats('2', INVITER)).regular).toBe(0)
  })

  it.each([
    { joinWindowMs: -1 },
    { fakeLeaveMs: Number.NaN },
    { resyncIntervalMs: 2 ** 31 },
    { syncConcurrency: 0 },
  ])('rejects %o', (options) => {
    const { client } = createFakeClient({ shape: 'v14' })
    expect(() => new InviteTracker(client, options)).toThrow(RangeError)
  })
})

describe('syncing', () => {
  it('limits how many guilds sync at once and reports each', async () => {
    const fake = createFakeClient({ shape: 'v14' })
    let running = 0
    let mostRunning = 0
    for (const id of ['1', '2', '3', '4', '5']) {
      const { guild } = fake.addGuild(id)
      vi.spyOn(guild.invites, 'fetch').mockImplementation(async () => {
        running += 1
        mostRunning = Math.max(mostRunning, running)
        await new Promise((resolve) => setTimeout(resolve, 10))
        running -= 1
        return new Map()
      })
    }
    const tracker = new InviteTracker(fake.client, { syncConcurrency: 2 })
    const synced: string[] = []
    tracker.on('guildSync', (guildId, { status }) => synced.push(`${guildId}:${status}`))
    await tracker.start()
    await vi.advanceTimersByTimeAsync(100)
    expect(mostRunning).toBe(2)
    expect(synced.toSorted()).toEqual(['1:ready', '2:ready', '3:ready', '4:ready', '5:ready'])
  })

  it('resyncs periodically within 10 percent of the interval', async () => {
    const { guild } = await setUp({ resyncIntervalMs: 1000 })
    const before = guild.requests.invites
    await vi.advanceTimersByTimeAsync(899)
    expect(guild.requests.invites).toBe(before)
    await vi.advanceTimersByTimeAsync(202)
    expect(guild.requests.invites).toBe(before + 1)
    await vi.advanceTimersByTimeAsync(1100)
    expect(guild.requests.invites).toBeGreaterThan(before + 1)
  })

  it('does not resync with an interval of 0', async () => {
    const { guild } = await setUp({ resyncIntervalMs: 0 })
    const before = guild.requests.invites
    await vi.advanceTimersByTimeAsync(DAY)
    expect(guild.requests.invites).toBe(before)
  })

  it('syncs new guilds and forgets removed ones', async () => {
    const { addGuild, removeGuild, tracker } = await setUp()
    const added = addGuild('2')
    await vi.advanceTimersByTimeAsync(0)
    expect(added.requests.invites).toBe(1)
    added.join(ANN, 'untracked')
    removeGuild('2')
    await settle()
    expect(added.requests.invites).toBe(1)
    await expect(tracker.syncGuild('2')).rejects.toThrow(UnknownGuildError)
  })
})

describe('opening and delayed writes', () => {
  it('rejects start when the store cannot be opened, but keeps listening', async () => {
    const fake = createFakeClient({ shape: 'v14' })
    const cause = new Error('locked')
    const store: InviteStore = { ...memoryStore(), open: () => Promise.reject(cause) }
    const tracker = new InviteTracker(fake.client, { storage: store })
    await expect(tracker.start()).rejects.toMatchObject({ name: 'StoreError', cause })
    expect(fake.client.listenerCount('guildMemberAdd')).toBe(1)
  })

  it('collects writes for writeDelayMs and includes them in statistics meanwhile', async () => {
    const store = { ...memoryStore(), writeDelayMs: 1000 }
    const append = vi.spyOn(store, 'append')
    const { guild, tracker, joins } = await setUp({ storage: store })
    guild.join(ANN, { code: 'a' })
    await settle()
    guild.join(BEN, { code: 'a' })
    await settle()
    expect(joins).toHaveLength(2)
    expect(append).not.toHaveBeenCalled()
    expect((await tracker.fetchStats('1', INVITER)).regular).toBe(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(append).toHaveBeenCalledOnce()
    expect((await tracker.fetchStats('1', INVITER)).regular).toBe(2)
  })

  it('writes collected records on destroy', async () => {
    const store = { ...memoryStore(), writeDelayMs: 1000 }
    const { tracker } = await setUp({ storage: store })
    await tracker.addBonus('1', INVITER, 1)
    await tracker.destroy()
    expect((await store.load('1', null)).records).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('lifecycle', () => {
  it('starts and stops only once, and records waiting members before it stops', async () => {
    const store = memoryStore()
    const close = vi.spyOn(store, 'close')
    const { client, guild, tracker, joins } = await setUp({ storage: store })
    await tracker.start()
    guild.join(ANN, { code: 'a' })
    await Promise.all([tracker.destroy(), tracker.destroy()])
    expect(joins).toHaveLength(1)
    expect((await store.load('1', null)).records).toHaveLength(1)
    expect(close).toHaveBeenCalledOnce()
    expect(client.eventNames()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    await expect(tracker.start()).rejects.toThrow(TrackerDestroyedError)
    await expect(tracker.fetchStats('1', INVITER)).rejects.toThrow(TrackerDestroyedError)
  })

  it('relays invite events after the cache was updated', async () => {
    const { guild, tracker } = await setUp()
    const seen: string[] = []
    tracker.on(InviteEvents.InviteCreate, ({ code }) => seen.push(`+${code}`))
    tracker.on(InviteEvents.InviteDelete, ({ code }) => seen.push(`-${code}`))
    guild.createInvite({ code: 'c' })
    guild.deleteInvite('c')
    expect(seen).toEqual(['+c', '-c'])
  })
})

describe('storage: false', () => {
  it('attributes joins but refuses statistics', async () => {
    const { guild, tracker, joins, leaves } = await setUp({ storage: false })
    guild.join(ANN, { code: 'a' })
    await settle()
    guild.leave(ANN)
    await settle()
    expect(joins).toMatchObject([[ANN, { type: 'normal' }]])
    expect(leaves).toEqual([[ANN, null]])
    expect(tracker.capabilities).toBeNull()
    // @ts-expect-error Statistics need a storage.
    await expect(tracker.fetchStats('1', INVITER)).rejects.toThrow(StorageDisabledError)
  })
})

describe('store capabilities', () => {
  const withoutPeriods = () => {
    const store = memoryStore()
    return {
      ...store,
      capabilities: { ...store.capabilities, periodQuery: false },
    } as const satisfies InviteStore
  }

  it('refuses a period at compile time and at run time', async () => {
    const { tracker } = await setUp({ storage: withoutPeriods() })
    await expect(
      // @ts-expect-error This store has no periodQuery.
      tracker.fetchStats('1', INVITER, { since: 0 }),
    ).rejects.toThrow(UnsupportedByStoreError)
    expect((await tracker.fetchStats('1', INVITER, { label: 'x' })).total).toBe(0)
  })
})

describe('diagnose', () => {
  it('reports the client, the permissions and how joins were attributed', async () => {
    const { guild, tracker } = await setUp()
    guild.join(ANN, { code: 'a' })
    await settle()
    guild.join(BEN, 'untracked')
    guild.addBot('30', INVITER)
    await settle()
    expect(await tracker.diagnose()).toEqual({
      intents: { guilds: true, guildMembers: true, guildInvites: true },
      guildMemberPartial: false,
      storage: memoryStore().capabilities,
      guilds: [
        {
          guildId: '1',
          status: 'ready',
          permissions: { manageGuild: true, manageChannels: false, viewAuditLog: false },
          cachedInvites: 2,
          lastSyncedAt: NOW + 2 * WINDOW,
          attribution: {
            joins: 2,
            byType: { normal: 1, vanity: 0, bot: 1, ambiguous: 0, permissions: 0, unknown: 1 },
            successRate: 0.5,
          },
        },
      ],
    })
    await expect(tracker.diagnose('404')).rejects.toThrow(UnknownGuildError)
  })
})

it('gives handlers the same types for strings and constants', async () => {
  const { tracker } = await setUp()
  tracker.on('guildMemberAdd', (member, invite) => {
    expectTypeOf(member).toEqualTypeOf<MemberLike>()
    expectTypeOf(invite).toEqualTypeOf<Attribution>()
  })
  tracker.on(InviteEvents.GuildMemberAdd, (member, invite) => {
    expectTypeOf(member).toEqualTypeOf<MemberLike>()
    expectTypeOf(invite).toEqualTypeOf<Attribution>()
  })
})

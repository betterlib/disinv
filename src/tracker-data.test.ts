import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StorageDisabledError, StoreError, UnsupportedByStoreError } from './errors'
import type { InviteTrackerOptions, StorageOption } from './options'
import type { InviteStore } from './store'
import { memoryStore } from './stores/memory'
import { createFakeClient } from './testing'
import { InviteTracker } from './tracker'

const NOW = Date.UTC(2026, 0, 1)
const DAY = 86_400_000

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
})
afterEach(() => {
  vi.useRealTimers()
})

const settle = () => vi.advanceTimersByTimeAsync(300)

const setUp = async <Storage extends StorageOption = 'memory'>(
  options: InviteTrackerOptions<Storage> = {},
) => {
  const fake = createFakeClient({ shape: 'v14' })
  const guild = fake.addGuild('1')
  guild.createInvite({ code: 'a', inviterId: '10' })
  guild.createInvite({ code: 'b', inviterId: '11' })
  const tracker = new InviteTracker(fake.client, options)
  const milestones: string[] = []
  const errors: unknown[] = []
  tracker.on('milestone', (guildId, userId, milestone) =>
    milestones.push(`${guildId} ${userId} ${milestone}`),
  )
  tracker.on('error', (error) => errors.push(error))
  await tracker.start()
  await vi.advanceTimersByTimeAsync(0)
  return { ...fake, guild, tracker, milestones, errors }
}

describe('milestones', () => {
  it('fire once per inviter, also when the total falls and rises again', async () => {
    const { guild, tracker, milestones } = await setUp({ milestones: [2, 1] })
    guild.join('20', { code: 'a' })
    await settle()
    expect(milestones).toEqual(['1 10 1'])
    guild.join('21', { code: 'a' })
    await settle()
    expect(milestones).toEqual(['1 10 1', '1 10 2'])
    await tracker.removeBonus('1', '10', 2)
    await tracker.addBonus('1', '10', 2)
    expect(milestones).toHaveLength(2)
  })

  it('fire after the join was announced', async () => {
    const { guild, tracker } = await setUp({ milestones: [1] })
    const order: string[] = []
    tracker.on('milestone', () => order.push('milestone'))
    tracker.on('guildMemberAdd', () => order.push('join'))
    guild.join('20', { code: 'a' })
    await settle()
    expect(order).toEqual(['join', 'milestone'])
  })

  it('fire for every inviter of an ambiguous batch', async () => {
    const { guild, milestones } = await setUp({ milestones: [1] })
    guild.join('20', { code: 'a' })
    guild.join('21', { code: 'b' })
    await settle()
    expect(milestones.sort()).toEqual(['1 10 1', '1 11 1'])
  })

  it('fire once when two gains happen at the same time', async () => {
    const { tracker, milestones } = await setUp({ milestones: [5] })
    await Promise.all([tracker.addBonus('1', '10', 5), tracker.addBonus('1', '10', 5)])
    expect(milestones).toEqual(['1 10 5'])
  })

  it('do not fire again after a restart, but do after a reset', async () => {
    const store = { ...memoryStore(), close: async () => {} }
    const first = await setUp({ storage: store, milestones: [5] })
    await first.tracker.addBonus('1', '10', 5)
    await first.tracker.destroy()

    const second = await setUp({ storage: store, milestones: [5] })
    await second.tracker.addBonus('1', '10', 1)
    expect(second.milestones).toEqual([])
    await second.tracker.resetStats('1', '10')
    await second.tracker.addBonus('1', '10', 5)
    expect(second.milestones).toEqual(['1 10 5'])
  })

  it('can differ by guild, and are checked', async () => {
    const { milestones, tracker } = await setUp({
      milestones: [1],
      guilds: { 1: { milestones: [3] } },
    })
    await tracker.addBonus('1', '10', 2)
    expect(milestones).toEqual([])
    await tracker.addBonus('1', '10', 1)
    expect(milestones).toEqual(['1 10 3'])
    const { client } = createFakeClient({ shape: 'v14' })
    expect(() => new InviteTracker(client, { milestones: [0] })).toThrow(RangeError)
    expect(() => new InviteTracker(client, { storage: false, milestones: [1] })).toThrow(
      StorageDisabledError,
    )
  })
})

describe('campaign labels', () => {
  it('apply to later joins and are counted over several codes', async () => {
    const { guild, tracker } = await setUp()
    guild.join('20', { code: 'a' })
    await settle()
    await tracker.setLabel('1', 'a', 'spring')
    await tracker.setLabel('1', 'b', 'spring')
    const joined = vi.fn()
    tracker.on('guildMemberAdd', joined)
    guild.join('21', { code: 'a' })
    await settle()
    guild.join('22', { code: 'b' })
    await settle()
    expect(joined.mock.calls.map(([, invite]) => invite.label)).toEqual(['spring', 'spring'])
    expect((await tracker.fetchLabelStats('1', 'spring')).regular).toBe(2)
    expect((await tracker.fetchLabelStats('1', 'autumn')).regular).toBe(0)
    expect((await tracker.fetchStats('1', '10', { label: 'spring' })).regular).toBe(1)
    expect((await tracker.fetchStats('1', '10')).regular).toBe(2)
  })

  it('can be changed, removed and listed', async () => {
    const { tracker } = await setUp()
    await tracker.setLabel('1', 'a', 'x')
    await tracker.setLabel('1', 'a', 'y')
    await tracker.setLabel('1', 'b', 'z')
    await tracker.setLabel('1', 'b', null)
    expect(await tracker.fetchLabels('1')).toEqual([{ code: 'a', label: 'y' }])
    await expect(tracker.setLabel('1', 'a', '')).rejects.toThrow(RangeError)
  })

  it('do not keep a join from being recorded when they cannot be read', async () => {
    const store = memoryStore()
    const { guild, tracker, errors } = await setUp({ storage: store })
    vi.spyOn(store, 'load').mockRejectedValueOnce(new Error('busy'))
    guild.join('20', { code: 'a' })
    await settle()
    expect(errors).toMatchObject([{ name: 'StoreError' }])
    expect((await tracker.fetchStats('1', '10')).regular).toBe(1)
  })
})

describe('activity', () => {
  it('is counted per day and refused by stores without periods', async () => {
    const { guild, tracker } = await setUp()
    guild.join('20', { code: 'a' })
    await settle()
    expect(await tracker.fetchActivity('1', { interval: 'day' })).toEqual([
      { date: '2026-01-01', joins: 1, fake: 0, leaves: 0 },
    ])

    const memory = memoryStore()
    const storage = {
      ...memory,
      capabilities: { ...memory.capabilities, periodQuery: false },
    } as const
    const { tracker: limited } = await setUp({ storage })
    // @ts-expect-error The store is known not to support periods.
    await expect(limited.fetchActivity('1', { interval: 'day' })).rejects.toThrow(
      UnsupportedByStoreError,
    )
  })
})

describe('retention', () => {
  it('deletes old records at the start and once a day', async () => {
    const store = { ...memoryStore(), close: async () => {} }
    const first = await setUp({ storage: store })
    await first.tracker.addBonus('1', '10', 1)
    await first.tracker.destroy()

    vi.setSystemTime(NOW + 2 * DAY)
    const { tracker } = await setUp({ storage: store, retentionMs: 1.5 * DAY })
    await vi.advanceTimersByTimeAsync(0)
    expect((await store.load('1', null)).records).toEqual([])

    await tracker.addBonus('1', '10', 2)
    await vi.advanceTimersByTimeAsync(DAY)
    expect((await tracker.fetchStats('1', '10')).bonus).toBe(2)
    await vi.advanceTimersByTimeAsync(DAY)
    expect((await tracker.fetchStats('1', '10')).bonus).toBe(0)
    await tracker.destroy()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('is off by default, and does not write when nothing has expired', async () => {
    const store = memoryStore()
    const rewrite = vi.spyOn(store, 'rewrite')
    const { tracker } = await setUp({ storage: store, guilds: { 1: { retentionMs: 100 * DAY } } })
    await tracker.addBonus('1', '10', 1)
    await tracker.addBonus('2', '10', 1)
    await vi.advanceTimersByTimeAsync(50 * DAY)
    expect(rewrite).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60 * DAY)
    expect((await tracker.fetchStats('1', '10')).bonus).toBe(0)
    expect((await tracker.fetchStats('2', '10')).bonus).toBe(1)
  })

  it('leaves the guilds of other shards alone', async () => {
    const store = memoryStore()
    const guildOfOtherShard = String(1n << 22n)
    const bonus = { type: 'bonus', userId: '10', amount: 1, createdAt: 0 } as const
    await store.append([
      { ...bonus, id: 'own', guildId: '1' },
      { ...bonus, id: 'other', guildId: guildOfOtherShard },
    ])
    const fake = createFakeClient({ shape: 'v14' })
    Object.assign(fake.client.options, { shards: [0], shardCount: 2 })
    const tracker = new InviteTracker(fake.client, { storage: store, retentionMs: DAY })
    await tracker.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(await store.guildIds()).toEqual([guildOfOtherShard])
    expect((await tracker.exportData()).events).toEqual([])
  })
})

describe('deletion', () => {
  it('removes a guild or a user, including records that were not written yet', async () => {
    const store = { ...memoryStore(), writeDelayMs: 60_000 }
    const { guild, tracker } = await setUp({ storage: store })
    guild.join('20', { code: 'a' })
    await settle()
    guild.join('21', { code: 'a' })
    await settle()
    await tracker.addBonus('2', '10', 1)

    await tracker.deleteUserData('1', '20')
    expect(await tracker.fetchInviter('1', '20')).toBeNull()
    expect((await tracker.fetchStats('1', '10')).regular).toBe(1)
    await tracker.deleteGuildData('1')
    expect((await tracker.fetchStats('1', '10')).regular).toBe(0)
    expect((await tracker.fetchStats('2', '10')).bonus).toBe(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await store.guildIds()).toEqual(['2'])
  })

  it('rejects when the store fails, instead of pretending', async () => {
    const store = memoryStore()
    const { tracker } = await setUp({ storage: store })
    vi.spyOn(store, 'rewrite').mockRejectedValue(new Error('disk full'))
    await expect(tracker.deleteGuildData('1')).rejects.toThrow(StoreError)
  })

  it.each([
    [true, []],
    [false, ['1']],
  ])('happens when the bot is removed: %s', async (deleteOnGuildDelete, expected) => {
    const store = memoryStore()
    const { tracker, removeGuild } = await setUp({ storage: store, deleteOnGuildDelete })
    await tracker.addBonus('1', '10', 1)
    removeGuild('1')
    await vi.advanceTimersByTimeAsync(0)
    expect(await store.guildIds()).toEqual(expected)
  })

  it('covers a join whose invite list is still being fetched', async () => {
    const store = memoryStore()
    const { client, guild, removeGuild } = await setUp({
      storage: store,
      deleteOnGuildDelete: true,
    })
    const invites = client.guilds.cache.get('1')?.invites
    if (!invites) throw new Error('the guild is missing')
    vi.spyOn(invites, 'fetch').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      return new Map()
    })
    guild.join('20', { code: 'a' })
    await settle()
    removeGuild('1')
    await vi.advanceTimersByTimeAsync(1000)
    expect(await store.guildIds()).toEqual([])
  })

  it('finishes before destroy closes the store, and covers a join in progress', async () => {
    const calls: string[] = []
    const memory = memoryStore()
    const store: InviteStore = {
      ...memory,
      append: async (records) => {
        calls.push('append')
        await new Promise((resolve) => setTimeout(resolve, 1000))
        await memory.append(records)
      },
      rewrite: async (...args) => {
        calls.push('rewrite')
        await memory.rewrite(...args)
      },
      close: async () => {
        calls.push(`close ${(await memory.guildIds()).length}`)
      },
    }
    const { guild, tracker, removeGuild } = await setUp({
      storage: store,
      deleteOnGuildDelete: true,
    })
    guild.join('20', { code: 'a' })
    await settle()
    removeGuild('1')
    const destroyed = tracker.destroy()
    await vi.advanceTimersByTimeAsync(1000)
    await destroyed
    expect(calls).toEqual(['append', 'rewrite', 'close 0'])
  })
})

describe('import and export', () => {
  const fill = async () => {
    const source = await setUp()
    source.guild.join('20', { code: 'a' })
    await settle()
    await source.tracker.setLabel('1', 'a', 'spring')
    await source.tracker.addBonus('2', '10', 3)
    return JSON.parse(JSON.stringify(await source.tracker.exportData()))
  }

  it('move everything to another tracker, once', async () => {
    const data = await fill()
    const { tracker } = await setUp()
    expect(await tracker.importData(data)).toEqual({ imported: 3, skipped: 0 })
    expect(await tracker.importData(data)).toEqual({ imported: 0, skipped: 3 })
    expect(await tracker.exportData()).toEqual(data)
    expect((await tracker.fetchStats('1', '10')).regular).toBe(1)
    expect((await tracker.fetchStats('2', '10')).bonus).toBe(3)
  })

  it('can be limited to a guild', async () => {
    const data = await fill()
    const { tracker } = await setUp()
    expect(await tracker.importData(data, { guildId: '2' })).toEqual({ imported: 1, skipped: 0 })
    expect((await tracker.exportData()).events).toHaveLength(1)
    expect((await tracker.exportData({ guildId: '1' })).events).toEqual([])
    await expect(tracker.importData(data, { guildId: '3', mode: 'replace' })).rejects.toThrow(
      RangeError,
    )
  })

  it('merge by time, so that an old reset does not remove newer events', async () => {
    const source = await setUp()
    await source.tracker.addBonus('1', '10', 100)
    vi.setSystemTime(NOW + 1000)
    await source.tracker.resetStats('1')
    const data = await source.tracker.exportData()

    vi.setSystemTime(NOW + 2000)
    const { tracker } = await setUp()
    await tracker.addBonus('1', '10', 1)
    await tracker.importData(data)
    expect((await tracker.fetchStats('1', '10')).bonus).toBe(1)
  })

  it('replace only the guilds in the data', async () => {
    const data = await fill()
    const { tracker } = await setUp()
    await tracker.addBonus('1', '10', 50)
    await tracker.addBonus('3', '10', 50)
    const first = await tracker.importData(data, { mode: 'replace' })
    expect(first).toEqual({ imported: 3, skipped: 0 })
    expect(await tracker.fetchStats('1', '10')).toMatchObject({ regular: 1, bonus: 0 })
    expect((await tracker.fetchStats('3', '10')).bonus).toBe(50)
  })

  it('write nothing when any part of the data is invalid', async () => {
    const data = await fill()
    const { tracker } = await setUp()
    data.events[2].amount = 'many'
    await expect(tracker.importData(data)).rejects.toThrow(/events\[2\]/)
    await expect(tracker.importData({ version: 2, events: [] })).rejects.toMatchObject({
      name: 'UnsupportedVersionError',
    })
    expect((await tracker.exportData()).events).toEqual([])
  })
})

import { describe, expect, it } from 'vitest'
import { type CachedInvite, createInviteCache, readInviteList } from './cache'

const invite = (code: string, uses = 0, rest: Partial<CachedInvite> = {}): CachedInvite => ({
  code,
  uses,
  inviterId: '1',
  maxUses: 0,
  expiresTimestamp: null,
  ...rest,
})

const at = (time: number) => ({ requestedAt: time, receivedAt: time })

const createSyncedCache = (list: readonly CachedInvite[]) => {
  const cache = createInviteCache({ tombstoneMs: 1000 })
  cache.sync(list, at(0))
  return cache
}

const codesOf = (deltas: readonly { invite: CachedInvite; uses: number }[] | null) =>
  deltas?.map(({ invite: { code }, uses }) => [code, uses])

describe('sync', () => {
  it('returns null for the first list because there is no baseline', () => {
    const cache = createInviteCache({ tombstoneMs: 1000 })
    expect(cache.hasBaseline()).toBe(false)
    expect(cache.sync([invite('a', 5)], at(0))).toBeNull()
    expect(cache.hasBaseline()).toBe(true)
  })

  it('updates the baseline so that the same uses are not reported twice', () => {
    const cache = createSyncedCache([invite('a', 5), invite('b')])
    expect(codesOf(cache.sync([invite('a', 7), invite('b')], at(1)))).toEqual([['a', 2]])
    expect(cache.sync([invite('a', 7), invite('b')], at(2))).toEqual([])
  })

  it('counts all uses of an invite whose creation was missed', () => {
    const cache = createSyncedCache([])
    expect(codesOf(cache.sync([invite('new', 1)], at(1)))).toEqual([['new', 1]])
  })

  it('keeps an invite created while the request was in flight', () => {
    const cache = createSyncedCache([])
    cache.add(invite('new', 0, { maxUses: 1 }), 15)
    cache.sync([], { requestedAt: 10, receivedAt: 20 })
    expect(cache.get('new')).toBeDefined()
    expect(cache.exhaustedBy(1, 20)).toEqual([])
  })

  it('does not revive an invite deleted while the request was in flight', () => {
    const cache = createSyncedCache([invite('a', 0, { maxUses: 2 })])
    cache.remove('a', 15)
    const deltas = cache.sync([invite('a', 1, { maxUses: 2 })], { requestedAt: 10, receivedAt: 20 })
    expect(codesOf(deltas)).toEqual([['a', 1]])
    expect(cache.get('a')).toBeUndefined()
    expect(codesOf(cache.exhaustedBy(1, 20))).toEqual([['a', 1]])
  })
})

describe('add', () => {
  it('does not reset the uses of an invite the list already reported', () => {
    const cache = createSyncedCache([invite('a', 3)])
    cache.add(invite('a', 0), 1)
    expect(cache.get('a')?.uses).toBe(3)
  })
})

describe('exhaustedBy', () => {
  it('finds a single-use invite that vanished without a delete event', () => {
    const cache = createSyncedCache([invite('once', 0, { maxUses: 1 })])
    cache.sync([], at(1))
    expect(codesOf(cache.exhaustedBy(1, 1))).toEqual([['once', 1]])
  })

  it.each([
    ['unlimited', invite('x')],
    ['far from its limit', invite('x', 0, { maxUses: 10 })],
    ['expired', invite('x', 0, { maxUses: 1, expiresTimestamp: 1 })],
  ])('ignores a deleted invite that is %s', (_, deleted) => {
    const cache = createSyncedCache([deleted])
    cache.remove('x', 1)
    expect(cache.exhaustedBy(1, 1)).toEqual([])
  })

  it('forgets deleted invites after tombstoneMs and once they are used', () => {
    const cache = createSyncedCache([
      invite('old', 0, { maxUses: 1 }),
      invite('used', 0, { maxUses: 1 }),
    ])
    cache.remove('old', 1)
    cache.remove('used', 500)
    expect(codesOf(cache.exhaustedBy(1, 1001))).toEqual([
      ['old', 1],
      ['used', 1],
    ])
    expect(codesOf(cache.exhaustedBy(1, 1002))).toEqual([['used', 1]])
    cache.forget(['used'])
    expect(cache.exhaustedBy(1, 1002)).toEqual([])
  })
})

describe('syncVanity', () => {
  it('reports gained uses only for the same code', () => {
    const cache = createSyncedCache([])
    expect(cache.syncVanity({ code: 'cool', uses: 5 })).toBeNull()
    expect(cache.syncVanity({ code: 'cool', uses: 6 })).toBe(1)
    expect(cache.syncVanity({ code: 'other', uses: 9 })).toBeNull()
  })
})

describe('readInviteList', () => {
  it('rejects a list without use counts instead of reading them as 0', () => {
    const base = { code: 'a', maxUses: null, inviterId: '1', expiresTimestamp: null }
    expect(readInviteList([{ ...base, uses: null }])).toBeNull()
    expect(readInviteList([{ ...base, uses: 0 }])).toEqual([invite('a')])
  })
})

import { deepStrictEqual, ok } from 'node:assert/strict'
import type { InviteEventRecord } from './records'
import type { InviteStore } from './store'

/** One place where a store keeps its data, empty at first. */
export type StoreTestStorage = {
  /** Opens a store. Calls after `close` must return a store with the same data. */
  open(): InviteStore | Promise<InviteStore>
  /** Deletes the data after the test. */
  dispose?(): void | Promise<void>
}

export type StoreTest = {
  readonly name: string
  readonly run: () => Promise<void>
}

const base = (id: string, guildId: string) => ({ id, guildId, createdAt: 1_767_225_600_000 })

const bonus = (id: string, guildId = '1', amount = 1): InviteEventRecord => ({
  ...base(id, guildId),
  type: 'bonus',
  userId: '9007199254740993',
  amount,
})

/** One record of every type, with values that are easy to damage. */
const SAMPLE_RECORDS: readonly InviteEventRecord[] = [
  {
    ...base('join', '1'),
    type: 'join',
    // Larger than Number.MAX_SAFE_INTEGER, so a conversion to a number changes it.
    userId: '9007199254740993',
    bot: false,
    attribution: 'ambiguous',
    inviterId: null,
    inviteCode: null,
    label: null,
    classification: 'regular',
    candidates: [
      { source: 'invite', code: 'a', inviterId: '10', label: 'comma, "quote"\nline' },
      { source: 'vanity', code: 'b', inviterId: null, label: null },
    ],
    batchId: 'batch',
    metadata: { nested: { text: '日本語 🎉', list: [1, null, true] } },
  },
  {
    ...base('credit', '1'),
    type: 'credit',
    batchId: 'batch',
    scope: 'inviter',
    inviterId: '10',
    inviteCode: 'a',
    label: '=SUM(A1), "x"\r\n\t// not a comment',
    amount: 2,
  },
  { ...base('leave', '1'), type: 'leave', userId: '20', joinId: 'join' },
  { ...base('leave-unknown', '1'), type: 'leave', userId: '21', joinId: null },
  {
    ...base('reclassify', '1'),
    type: 'reclassify',
    userId: '20',
    joinId: 'join',
    classification: 'fake',
  },
  bonus('bonus', '1', -5),
  { ...base('reset', '1'), type: 'reset', userId: null },
  { ...base('label', '1'), type: 'label', inviteCode: 'a', label: '' },
  { ...base('milestone', '1'), type: 'milestone', userId: '10', amount: 25 },
]

const idsOf = (records: readonly InviteEventRecord[]) => records.map(({ id }) => id)

const loadIds = async (store: InviteStore, guildId: string) =>
  idsOf((await store.load(guildId, null)).records)

/**
 * Tests that every `InviteStore` must pass, independent of the test runner.
 *
 * @example
 * for (const { name, run } of createStoreTests(() => {
 *   const database = createTestDatabase()
 *   return { open: () => myStore(database), dispose: () => database.drop() }
 * })) {
 *   it(name, run)
 * }
 */
export const createStoreTests = (
  createStorage: () => StoreTestStorage | Promise<StoreTestStorage>,
): readonly StoreTest[] => {
  const test = (name: string, check: (storage: StoreTestStorage) => Promise<void>): StoreTest => ({
    name,
    run: async () => {
      const storage = await createStorage()
      try {
        await check(storage)
      } finally {
        await storage.dispose?.()
      }
    },
  })

  const testStore = (name: string, check: (store: InviteStore) => Promise<void>) =>
    test(name, async (storage) => {
      const store = await storage.open()
      try {
        await store.open?.()
        await check(store)
      } finally {
        await store.close()
      }
    })

  return [
    testStore('returns an empty, complete log for a guild without records', async (store) => {
      const { records, complete } = await store.load('1', null)
      deepStrictEqual(records, [])
      deepStrictEqual(complete, true)
      deepStrictEqual(await store.guildIds(), [])
    }),

    testStore('returns every type of record unchanged and in order', async (store) => {
      await store.append(SAMPLE_RECORDS)
      deepStrictEqual((await store.load('1', null)).records, SAMPLE_RECORDS)
    }),

    testStore('returns only newer records for a cursor', async (store) => {
      await store.append([bonus('a')])
      const first = await store.load('1', null)
      await store.append([bonus('b'), bonus('c')])
      const second = await store.load('1', first.cursor)
      deepStrictEqual(idsOf(second.records), ['b', 'c'])
      deepStrictEqual(second.complete, false)
      deepStrictEqual((await store.load('1', second.cursor)).records, [])
    }),

    testStore('accepts a cursor that was taken before the first record', async (store) => {
      const { cursor } = await store.load('1', null)
      await store.append([bonus('a')])
      deepStrictEqual(idsOf((await store.load('1', cursor)).records), ['a'])
    }),

    testStore('keeps guilds apart', async (store) => {
      await store.append([bonus('a', '1'), bonus('b', '2'), bonus('c', '1')])
      deepStrictEqual(await loadIds(store, '1'), ['a', 'c'])
      deepStrictEqual(await loadIds(store, '2'), ['b'])
      deepStrictEqual([...(await store.guildIds())].sort(), ['1', '2'])
    }),

    testStore('ignores records that it already has', async (store) => {
      await store.append([bonus('a')])
      await store.append([bonus('a'), bonus('b'), bonus('b')])
      deepStrictEqual(await loadIds(store, '1'), ['a', 'b'])
    }),

    testStore('keeps the order of appends that were not awaited', async (store) => {
      const ids = Array.from({ length: 20 }, (_, index) => `r${index}`)
      await Promise.all(ids.map((id) => store.append([bonus(id)])))
      deepStrictEqual(await loadIds(store, '1'), ids)
    }),

    testStore('rewrites one guild and invalidates its cursors', async (store) => {
      await store.append([bonus('a'), bonus('b'), bonus('other', '2'), bonus('c')])
      const { cursor } = await store.load('1', null)
      await store.rewrite('1', (records) =>
        records.flatMap((record) => {
          if (record.id === 'a') return []
          return record.id === 'b' ? [{ ...record, metadata: { changed: true } }] : [record]
        }),
      )
      const { records, complete } = await store.load('1', cursor)
      deepStrictEqual(complete, true)
      deepStrictEqual(records, [{ ...bonus('b'), metadata: { changed: true } }, bonus('c')])
      deepStrictEqual(await loadIds(store, '2'), ['other'])

      await store.append([bonus('d')])
      deepStrictEqual(await loadIds(store, '1'), ['b', 'c', 'd'])
    }),

    testStore('keeps the order that a rewrite returns', async (store) => {
      await store.append([bonus('a'), bonus('other', '2'), bonus('b')])
      await store.rewrite('1', ([a, b]) => (a && b ? [bonus('new'), b, bonus('newer'), a] : []))
      deepStrictEqual(await loadIds(store, '1'), ['new', 'b', 'newer', 'a'])
      deepStrictEqual(await loadIds(store, '2'), ['other'])
    }),

    testStore('forgets a guild whose records were all removed', async (store) => {
      await store.append([bonus('a', '1'), bonus('b', '2')])
      await store.rewrite('1', () => [])
      deepStrictEqual(await loadIds(store, '1'), [])
      deepStrictEqual(await loadIds(store, '2'), ['b'])
    }),

    testStore('changes nothing when the transformation of a rewrite throws', async (store) => {
      await store.append([bonus('a')])
      const failed = await store
        .rewrite('1', () => {
          throw new Error('expected')
        })
        .then(
          () => false,
          () => true,
        )
      ok(failed, 'rewrite must reject')
      await store.append([bonus('b')])
      deepStrictEqual(await loadIds(store, '1'), ['a', 'b'])
    }),

    test('keeps its data after it was closed, if it is persistent', async (storage) => {
      const first = await storage.open()
      if (!first.capabilities.persistent) return first.close()
      await first.append(SAMPLE_RECORDS)
      await first.rewrite('1', (records) => records.filter(({ id }) => id !== 'leave'))
      await first.close()

      const second = await storage.open()
      try {
        const expected = SAMPLE_RECORDS.filter(({ id }) => id !== 'leave')
        deepStrictEqual((await second.load('1', null)).records, expected)
        await second.append([bonus('later')])
        deepStrictEqual((await loadIds(second, '1')).at(-1), 'later')
      } finally {
        await second.close()
      }
    }),

    test('shows changes of another process, if several may use it', async (storage) => {
      const first = await storage.open()
      if (!first.capabilities.multiProcess) return first.close()
      const other = await storage.open()
      try {
        await first.append([bonus('a')])
        const { cursor } = await other.load('1', null)
        await first.append([bonus('b')])
        deepStrictEqual(idsOf((await other.load('1', cursor)).records), ['b'])
        await first.rewrite('1', (records) => records.slice(1))
        const reloaded = await other.load('1', cursor)
        deepStrictEqual([idsOf(reloaded.records), reloaded.complete], [['b'], true])
      } finally {
        await other.close()
        await first.close()
      }
    }),
  ]
}

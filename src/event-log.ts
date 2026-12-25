import { StoreError } from './errors'
import type { InviteEventRecord } from './records'
import { createSerialQueue } from './serial-queue'
import type { InviteStore, RewriteRecords } from './store'

type LoadedLog = { readonly records: InviteEventRecord[]; readonly cursor: string }

/**
 * The event log in front of a store. Reads only what is new since the last read,
 * and keeps records whose write failed until a later write succeeds.
 */
export const createEventLog = (store: InviteStore, reportError: (error: StoreError) => void) => {
  const enqueue = createSerialQueue()
  const loadedByGuild = new Map<string, LoadedLog>()
  const { writeDelayMs = 0 } = store
  let unsaved: readonly InviteEventRecord[] = []
  let timer: NodeJS.Timeout | undefined

  const save = async () => {
    if (unsaved.length === 0) return
    const batch = unsaved
    await store.append(batch)
    unsaved = unsaved.slice(batch.length)
  }

  const saveOrReport = async () => {
    try {
      await save()
    } catch (cause) {
      const message = `Could not write ${unsaved.length} records. They are kept in memory and retried.`
      reportError(new StoreError(message, { cause }))
    }
  }

  const load = async (guildId: string) => {
    const known = loadedByGuild.get(guildId)
    const slice = await store.load(guildId, known?.cursor ?? null)
    const records = known && !slice.complete ? known.records : []
    for (const record of slice.records) records.push(record)
    loadedByGuild.set(guildId, { records, cursor: slice.cursor })
    return records
  }

  return {
    open: () =>
      enqueue(async () => {
        try {
          await store.open?.()
        } catch (cause) {
          throw new StoreError('Could not open the store.', { cause })
        }
      }),

    /**
     * Resolves once the records are written, or at once when the store collects writes.
     * Never rejects for a failed write: the records stay readable and are retried.
     */
    append: async (records: readonly InviteEventRecord[]) => {
      unsaved = [...unsaved, ...records]
      if (writeDelayMs === 0) return enqueue(saveOrReport)
      timer ??= setTimeout(() => {
        timer = undefined
        void enqueue(saveOrReport)
      }, writeDelayMs)
    },

    /** All records of a guild, including those that could not be written yet. */
    read: (guildId: string) =>
      enqueue(async (): Promise<readonly InviteEventRecord[]> => {
        const records = await load(guildId).catch((cause: unknown) => {
          throw new StoreError(`Could not read the records of guild ${guildId}.`, { cause })
        })
        const pending = unsaved.filter((record) => record.guildId === guildId)
        return pending.length === 0 ? records : [...records, ...pending]
      }),

    retry: () => enqueue(saveOrReport),

    /** Appends many records at once. Unlike `append`, rejects when they could not be written. */
    insert: (records: readonly InviteEventRecord[]) =>
      enqueue(async () => {
        try {
          await save()
          await store.append(records)
        } catch (cause) {
          throw new StoreError(`Could not write ${records.length} records.`, { cause })
        }
      }),

    /** Changes or removes existing records. Rejects when the store could not be written. */
    rewrite: (guildId: string, transform: RewriteRecords) =>
      enqueue(async () => {
        try {
          // Records that are not in the store yet would escape a deletion.
          await save()
          await store.rewrite(guildId, transform)
        } catch (cause) {
          throw new StoreError(`Could not change the records of guild ${guildId}.`, { cause })
        }
      }),

    guildIds: () =>
      enqueue(async () => {
        try {
          const stored = await store.guildIds()
          return [...new Set([...stored, ...unsaved.map(({ guildId }) => guildId)])]
        } catch (cause) {
          throw new StoreError('Could not list the guilds of the store.', { cause })
        }
      }),

    /** Drops the in-memory copy of a guild. The store keeps its data. */
    release: (guildId: string) => {
      loadedByGuild.delete(guildId)
    },

    /** Rejects when records are still unsaved, because they would be lost. */
    close: () => {
      clearTimeout(timer)
      return enqueue(async () => {
        try {
          await save()
        } catch (cause) {
          throw new StoreError(`Lost ${unsaved.length} records on close.`, { cause })
        } finally {
          await store.close()
        }
      })
    },
  }
}

export type EventLog = ReturnType<typeof createEventLog>

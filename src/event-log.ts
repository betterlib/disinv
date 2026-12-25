import { StoreError } from './errors'
import type { InviteEventRecord } from './records'
import { createSerialQueue } from './serial-queue'
import type { InviteStore } from './store'

type LoadedLog = { readonly records: InviteEventRecord[]; readonly cursor: string }

/**
 * The event log in front of a store. Reads only what is new since the last read,
 * and keeps records whose write failed until a later write succeeds.
 */
export const createEventLog = (store: InviteStore, reportError: (error: StoreError) => void) => {
  const enqueue = createSerialQueue()
  const loadedByGuild = new Map<string, LoadedLog>()
  let unsaved: readonly InviteEventRecord[] = []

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
    /** Never rejects for a failed write: the records stay readable and are retried. */
    append: (records: readonly InviteEventRecord[]) => {
      unsaved = [...unsaved, ...records]
      return enqueue(saveOrReport)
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

    /** Drops the in-memory copy of a guild. The store keeps its data. */
    release: (guildId: string) => {
      loadedByGuild.delete(guildId)
    },

    /** Rejects when records are still unsaved, because they would be lost. */
    close: () =>
      enqueue(async () => {
        try {
          await save()
        } catch (cause) {
          throw new StoreError(`Lost ${unsaved.length} records on close.`, { cause })
        } finally {
          await store.close()
        }
      }),
  }
}

export type EventLog = ReturnType<typeof createEventLog>

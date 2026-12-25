import type { InviteEventRecord } from '../records'
import type { InviteStore } from '../store'

/**
 * Keeps the event log in memory. This is the default store, and everything is lost on restart.
 *
 * @example
 * new InviteTracker(client, { storage: memoryStore() })
 */
export const memoryStore = () => {
  const recordsByGuild = new Map<string, InviteEventRecord[]>()
  const knownIds = new Set<string>()

  return {
    capabilities: {
      persistent: false,
      multiProcess: false,
      appendOnly: true,
      periodQuery: true,
    },
    load: async (guildId, cursor) => {
      const records = recordsByGuild.get(guildId) ?? []
      return {
        records: records.slice(Number(cursor ?? 0)),
        cursor: String(records.length),
        complete: cursor === null,
      }
    },
    append: async (records) => {
      for (const record of records) {
        if (knownIds.has(record.id)) continue
        knownIds.add(record.id)
        const known = recordsByGuild.get(record.guildId)
        if (known) known.push(record)
        else recordsByGuild.set(record.guildId, [record])
      }
    },
    close: async () => {},
  } as const satisfies InviteStore
}

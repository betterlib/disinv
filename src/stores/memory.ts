import type { InviteStore } from '../store'
import { createRecordIndex, rewriteGuildRecords } from './shared/record-index'

/**
 * Keeps the event log in memory. This is the default store, and everything is lost on restart.
 *
 * @example
 * new InviteTracker(client, { storage: memoryStore() })
 */
export const memoryStore = () => {
  let index = createRecordIndex([])

  return {
    capabilities: {
      persistent: false,
      multiProcess: false,
      appendOnly: true,
      periodQuery: true,
    },
    load: async (guildId, cursor) => index.load(guildId, cursor),
    append: async (records) => index.add(records),
    rewrite: async (guildId, transform) => {
      index = createRecordIndex(rewriteGuildRecords(index.all, guildId, transform))
    },
    guildIds: async () => index.guildIds(),
    close: async () => {},
  } as const satisfies InviteStore
}

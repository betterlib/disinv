import type { InviteEventRecord } from '../../records'
import type { StoreSlice } from '../../store'

let nextEpoch = 0

/**
 * Records in memory, by guild. Cursors belong to one index: when the data is replaced,
 * create a new index, and readers with an old cursor receive everything again.
 */
export const createRecordIndex = (initial: Iterable<InviteEventRecord>) => {
  const epoch = nextEpoch++
  const all: InviteEventRecord[] = []
  const knownIds = new Set<string>()
  const byGuild = new Map<string, InviteEventRecord[]>()

  const withoutKnown = (records: readonly InviteEventRecord[]) => {
    const seen = new Set<string>()
    return records.filter(({ id }) => {
      if (knownIds.has(id) || seen.has(id)) return false
      seen.add(id)
      return true
    })
  }

  const add = (records: Iterable<InviteEventRecord>) => {
    for (const record of records) {
      if (knownIds.has(record.id)) continue
      knownIds.add(record.id)
      all.push(record)
      const guildRecords = byGuild.get(record.guildId)
      if (guildRecords) guildRecords.push(record)
      else byGuild.set(record.guildId, [record])
    }
  }
  add(initial)

  return {
    /** Every record in the order in which it was appended. */
    all: all as readonly InviteEventRecord[],
    add,
    /** The records that `add` would not skip. */
    withoutKnown,
    guildIds: () => [...byGuild.keys()],
    load: (guildId: string, cursor: string | null): StoreSlice => {
      const records = byGuild.get(guildId) ?? []
      const [cursorEpoch, offset] = (cursor ?? '').split(':')
      const isCurrent = cursorEpoch === String(epoch)
      return {
        records: records.slice(isCurrent ? Number(offset) : 0),
        cursor: `${epoch}:${records.length}`,
        complete: !isCurrent,
      }
    },
  }
}

export type RecordIndex = ReturnType<typeof createRecordIndex>

/** Replaces the records of one guild with what `transform` returns, in that order. */
export const rewriteGuildRecords = (
  all: readonly InviteEventRecord[],
  guildId: string,
  transform: (records: readonly InviteEventRecord[]) => readonly InviteEventRecord[],
) => {
  const transformed = transform(all.filter((record) => record.guildId === guildId))
  let next = 0
  // The other guilds keep their place, so that a file changes as little as possible.
  const replaced = all.flatMap((record) => {
    if (record.guildId !== guildId) return [record]
    const replacement = transformed[next]
    next += 1
    return replacement ? [replacement] : []
  })
  return [...replaced, ...transformed.slice(next)]
}

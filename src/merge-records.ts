import type { InviteEventRecord } from './records'

/**
 * Inserts records into a log by their time. Statistics depend on the order: an old reset at the
 * end of the log would also reset everything that happened after it.
 */
export const mergeRecords = (
  existing: readonly InviteEventRecord[],
  added: readonly InviteEventRecord[],
): readonly InviteEventRecord[] => {
  const merged: InviteEventRecord[] = []
  let next = 0
  for (const record of existing) {
    while (next < added.length) {
      const candidate = added[next]
      if (!candidate || candidate.createdAt >= record.createdAt) break
      merged.push(candidate)
      next += 1
    }
    merged.push(record)
  }
  return [...merged, ...added.slice(next)]
}

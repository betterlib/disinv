import type { InviteEventRecord } from './records'

/**
 * Removes a user from the log. Records about the user go away. Joins of other members stay,
 * but no longer name the user as their inviter.
 */
export const removeUser = (
  records: readonly InviteEventRecord[],
  userId: string,
): readonly InviteEventRecord[] => {
  const removedByBatch = new Map<string, number>()
  for (const record of records) {
    if (record.type !== 'join' || record.userId !== userId || record.batchId === null) continue
    removedByBatch.set(record.batchId, (removedByBatch.get(record.batchId) ?? 0) + 1)
  }
  const withoutUser = (inviterId: string | null) => (inviterId === userId ? null : inviterId)

  const strip = (record: InviteEventRecord): readonly InviteEventRecord[] => {
    switch (record.type) {
      case 'join':
        if (record.userId === userId) return []
        return [
          {
            ...record,
            inviterId: withoutUser(record.inviterId),
            candidates: record.candidates.map((candidate) => ({
              ...candidate,
              inviterId: withoutUser(candidate.inviterId),
            })),
          },
        ]
      case 'credit': {
        // Any use of the batch may have been the removed member, so none may still count them.
        const amount = record.amount - (removedByBatch.get(record.batchId) ?? 0)
        return amount > 0 ? [{ ...record, amount, inviterId: withoutUser(record.inviterId) }] : []
      }
      case 'leave':
      case 'reclassify':
      case 'bonus':
      case 'reset':
      case 'milestone':
        return record.userId === userId ? [] : [record]
      case 'label':
        return [record]
    }
  }
  return records.flatMap(strip)
}

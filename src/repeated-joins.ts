import type { InviteEventRecord } from './records'

const DAY = 86_400_000

/** How far the clock of this machine may be behind the clock of Discord. */
const CLOCK_TOLERANCE_MS = 10_000

/** The recorded join times of those users who, according to the records, have not left. */
export const deriveOpenJoins = (
  records: Iterable<InviteEventRecord>,
  userIds: ReadonlySet<string>,
): ReadonlyMap<string, number> => {
  const openJoins = new Map<string, number>()
  for (const record of records) {
    if (record.type === 'join' && userIds.has(record.userId)) {
      openJoins.set(record.userId, record.createdAt)
    } else if (record.type === 'leave') {
      openJoins.delete(record.userId)
    }
  }
  return openJoins
}

/**
 * Whether a join event is about someone who was already a member. Discord documents that
 * GUILD_MEMBER_ADD may be sent for them too. Such an event has the time of the original join.
 */
export const isRepeatedJoin = (
  { joinedTimestamp, receivedAt }: { joinedTimestamp: number | null; receivedAt: number },
  recordedJoin: number | undefined,
) => {
  // v13 turns a missing time into 0.
  if (!joinedTimestamp) return false
  // Members who joined before the tracker was in use have no record. The limit is generous,
  // because events can be replayed after a reconnect and the clock of this machine can be wrong.
  if (receivedAt - joinedTimestamp > DAY) return true
  return recordedJoin !== undefined && joinedTimestamp <= recordedJoin + CLOCK_TOLERANCE_MS
}

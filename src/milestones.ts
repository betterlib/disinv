import type { InviteEventRecord, MilestoneRecord } from './records'
import { type CountingRules, deriveLeaderboard } from './stats'

/** Milestones that must not fire again, by inviter. A reset makes them available again. */
export const findAnnouncedMilestones = (records: Iterable<InviteEventRecord>) => {
  const byUser = new Map<string, MilestoneRecord[]>()
  for (const record of records) {
    if (record.type === 'milestone') {
      const announced = byUser.get(record.userId)
      if (announced) announced.push(record)
      else byUser.set(record.userId, [record])
    } else if (record.type === 'reset') {
      if (record.userId === null) byUser.clear()
      else byUser.delete(record.userId)
    }
  }
  return byUser
}

/** Milestones that the given inviters have reached and that were not announced yet. */
export const deriveNewMilestones = (
  records: readonly InviteEventRecord[],
  userIds: readonly string[],
  milestones: readonly number[],
  rules: CountingRules,
) => {
  const announced = findAnnouncedMilestones(records)
  const totals = new Map(
    deriveLeaderboard(records, rules).map(({ userId, total }) => [userId, total]),
  )
  return [...new Set(userIds)].flatMap((userId) => {
    const known = new Set(announced.get(userId)?.map(({ amount }) => amount))
    return milestones
      .filter((amount) => amount <= (totals.get(userId) ?? 0) && !known.has(amount))
      .map((amount) => ({ userId, amount }))
  })
}

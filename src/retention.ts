import { findAnnouncedMilestones } from './milestones'
import type { InviteEventRecord } from './records'

/**
 * Leaves out records from before `cutoff`.
 *
 * The current labels stay because they are settings, and announced milestones stay because
 * they would fire twice otherwise. An ambiguous batch stays until all of it has expired,
 * because its credits cannot be judged without its joins.
 */
export const dropExpired = (records: readonly InviteEventRecord[], cutoff: number) => {
  const isCurrent = ({ createdAt }: InviteEventRecord) => createdAt >= cutoff
  const batchIdOf = (record: InviteEventRecord) =>
    record.type === 'join' || record.type === 'credit' ? record.batchId : null

  const currentBatches = new Set(records.filter(isCurrent).map(batchIdOf))
  currentBatches.delete(null)
  const announced = new Set<InviteEventRecord>(
    [...findAnnouncedMilestones(records).values()].flat(),
  )
  const lastLabels = new Map(
    records.flatMap((record) =>
      record.type === 'label' ? [[record.inviteCode, record] as const] : [],
    ),
  )
  const kept = new Set<InviteEventRecord>([...announced, ...lastLabels.values()])

  return records.filter(
    (record) => isCurrent(record) || kept.has(record) || currentBatches.has(batchIdOf(record)),
  )
}

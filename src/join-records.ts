import type { attributeJoins } from './attribution'
import type { CreditRecord, JoinClassification, JoinRecord } from './records'

export type JoiningMember = {
  readonly userId: string
  readonly bot: boolean
  readonly joinedAt: number
  readonly classification: JoinClassification
}

/** Turns one attributed batch into the records to append. */
export const createJoinRecords = (
  members: readonly JoiningMember[],
  { attribution, credits }: Pick<ReturnType<typeof attributeJoins>, 'attribution' | 'credits'>,
  {
    guildId,
    createId,
    now,
  }: {
    readonly guildId: string
    readonly createId: (now: number) => string
    readonly now: number
  },
): readonly (JoinRecord | CreditRecord)[] => {
  const batchId = attribution.type === 'ambiguous' ? createId(now) : null

  const joinRecords = members.map(
    ({ userId, bot, joinedAt, classification }): JoinRecord => ({
      id: createId(now),
      guildId,
      createdAt: joinedAt,
      type: 'join',
      userId,
      bot,
      attribution: attribution.type,
      inviterId: attribution.inviterId,
      inviteCode: attribution.code,
      label: attribution.label,
      classification,
      candidates: attribution.candidates,
      batchId,
    }),
  )
  if (batchId === null) return joinRecords

  const creditRecords = credits.map(
    ({ scope, candidate, amount }): CreditRecord => ({
      id: createId(now),
      guildId,
      createdAt: now,
      type: 'credit',
      batchId,
      scope,
      inviterId: candidate.inviterId,
      inviteCode: candidate.code,
      label: candidate.label,
      amount,
    }),
  )
  return [...joinRecords, ...creditRecords]
}

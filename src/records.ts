import type { Attribution, InviteCandidate } from './attribution'

type RecordBase = {
  /** ULID. Sorts in creation order. */
  readonly id: string
  readonly guildId: string
  /** Epoch milliseconds. */
  readonly createdAt: number
  readonly metadata?: Readonly<Record<string, unknown>>
}

export type JoinClassification = 'regular' | 'fake'

/** A member joined. `userId` is the new member. */
export type JoinRecord = RecordBase & {
  readonly type: 'join'
  readonly userId: string
  readonly bot: boolean
  readonly attribution: Attribution['type']
  /** `null` when unknown, or when the candidates have different inviters. */
  readonly inviterId: string | null
  /** `null` when unknown, or when there is more than one candidate. */
  readonly inviteCode: string | null
  readonly label: string | null
  readonly classification: JoinClassification
  /** Every invite the member may have used. Empty unless `attribution` is `ambiguous`. */
  readonly candidates: readonly InviteCandidate[]
  /** Links ambiguous joins to the credits of the same batch. */
  readonly batchId: string | null
}

/**
 * Invite uses that are certain although nobody can tell which member of the batch made them.
 * Statistics count a credit only as far as the batch has members in good standing.
 */
export type CreditRecord = RecordBase & {
  readonly type: 'credit'
  readonly batchId: string
  /** `code` when the joins of the batch already name the inviter, so only the code is credited. */
  readonly scope: 'inviter' | 'code'
  readonly inviterId: string | null
  readonly inviteCode: string
  readonly label: string | null
  readonly amount: number
}

/** A member left. `joinId` is `null` when the join was never recorded. */
export type LeaveRecord = RecordBase & {
  readonly type: 'leave'
  readonly userId: string
  readonly joinId: string | null
}

/** Changes the classification of an earlier join. */
export type ReclassifyRecord = RecordBase & {
  readonly type: 'reclassify'
  readonly userId: string
  readonly joinId: string
  readonly classification: JoinClassification
}

/** Manual adjustment. `userId` is the inviter who receives it, `amount` may be negative. */
export type BonusRecord = RecordBase & {
  readonly type: 'bonus'
  readonly userId: string
  readonly amount: number
}

/** Ignores everything recorded earlier for one inviter, or for the guild when `userId` is `null`. */
export type ResetRecord = RecordBase & {
  readonly type: 'reset'
  readonly userId: string | null
}

/** Sets or, with `null`, removes the campaign label of an invite. Applies to later joins. */
export type LabelRecord = RecordBase & {
  readonly type: 'label'
  readonly inviteCode: string
  readonly label: string | null
}

/** An inviter reached a milestone. Prevents it from firing twice. */
export type MilestoneRecord = RecordBase & {
  readonly type: 'milestone'
  readonly userId: string
  readonly amount: number
}

/** One entry of the event log. Every statistic is derived from these. */
export type InviteEventRecord =
  | JoinRecord
  | CreditRecord
  | LeaveRecord
  | ReclassifyRecord
  | BonusRecord
  | ResetRecord
  | LabelRecord
  | MilestoneRecord

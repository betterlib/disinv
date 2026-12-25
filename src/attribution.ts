import type { InviteDelta } from './cache'

/** An invite that a member may have used. */
export type InviteCandidate = {
  readonly source: 'invite' | 'vanity'
  readonly code: string
  readonly inviterId: string | null
  readonly label: string | null
}

/**
 * How a member joined.
 *
 * - `normal`: exactly one invite explains the join.
 * - `vanity`: the vanity URL explains the join.
 * - `bot`: a bot was added. `inviterId` is known only with audit logs.
 * - `ambiguous`: several explanations are possible, see `candidates`.
 *   `inviterId` is still set when every candidate has the same inviter.
 * - `permissions`: the bot may not read the invites.
 * - `unknown`: nothing explains the join.
 */
export type Attribution = {
  readonly type: 'normal' | 'vanity' | 'bot' | 'ambiguous' | 'permissions' | 'unknown'
  readonly inviterId: string | null
  readonly code: string | null
  readonly label: string | null
  readonly candidates: readonly InviteCandidate[]
}

/** Uses of one invite within an ambiguous batch. */
export type BatchCredit = {
  readonly scope: 'inviter' | 'code'
  readonly candidate: InviteCandidate
  readonly amount: number
}

/** What is known about the invites after a batch of joins. */
export type InviteObservation =
  | { readonly status: 'permissions' | 'unknown' }
  | {
      readonly status: 'compared'
      readonly deltas: readonly InviteDelta[]
      /** Deleted invites from `InviteCache.exhaustedBy`. */
      readonly exhausted: readonly InviteDelta[]
      /**
       * `none` without a vanity URL, `unverified` when there is one but its uses are not known.
       * An unverified vanity URL keeps a deleted invite from being taken as certain.
       */
      readonly vanity: 'none' | 'unverified' | { readonly code: string; readonly uses: number }
    }

type Source = { readonly candidate: InviteCandidate; readonly uses: number }

const sumUses = (sources: readonly { readonly uses: number }[]) =>
  sources.reduce((total, { uses }) => total + uses, 0)

/** An invite deleted while its list was in flight shows up both as a delta and as exhausted. */
const mergeByCode = (sources: readonly Source[]) => {
  const merged = new Map<string, Source>()
  for (const source of sources) {
    const key = `${source.candidate.source}:${source.candidate.code}`
    merged.set(key, { ...source, uses: source.uses + (merged.get(key)?.uses ?? 0) })
  }
  return [...merged.values()]
}

/** Joins that live invites do not explain. Only then are vanity uses and deleted invites needed. */
export const countUnexplainedJoins = (joins: number, deltas: readonly InviteDelta[]) =>
  Math.max(0, joins - sumUses(deltas))

const withoutInvite = (type: Attribution['type'], inviterId: string | null = null) =>
  ({ type, inviterId, code: null, label: null, candidates: [] }) satisfies Attribution

export const attributeBot = (inviterId: string | null) => withoutInvite('bot', inviterId)

const certain = ({ source, ...invite }: InviteCandidate): Attribution => ({
  type: source === 'vanity' ? 'vanity' : 'normal',
  ...invite,
  candidates: [],
})

/**
 * Attributes a batch of human joins that share one invite list.
 *
 * All members of a batch get the same attribution, because Discord only reports use counts.
 * `credits` holds the uses that are certain for an ambiguous batch.
 */
export const attributeJoins = (
  joins: number,
  observation: InviteObservation,
  labelOf: (code: string) => string | null,
): {
  readonly attribution: Attribution
  readonly credits: readonly BatchCredit[]
  readonly usedCodes: readonly string[]
} => {
  if (observation.status !== 'compared') {
    return { attribution: withoutInvite(observation.status), credits: [], usedCodes: [] }
  }

  const { deltas, exhausted, vanity } = observation
  const toSource = ({ invite, uses }: InviteDelta): Source => ({
    candidate: {
      source: 'invite',
      code: invite.code,
      inviterId: invite.inviterId,
      label: labelOf(invite.code),
    },
    uses,
  })

  const live = mergeByCode(deltas.map(toSource))
  const needsMore = countUnexplainedJoins(joins, deltas) > 0
  const deleted = needsMore ? exhausted.map(toSource) : []
  const vanitySources: readonly Source[] =
    needsMore && typeof vanity === 'object' && vanity.uses > 0
      ? [
          {
            candidate: { source: 'vanity', code: vanity.code, inviterId: null, label: null },
            uses: vanity.uses,
          },
        ]
      : []

  const sources = mergeByCode([...live, ...deleted, ...vanitySources])
  const [onlySource, ...otherSources] = sources
  if (!onlySource) return { attribution: withoutInvite('unknown'), credits: [], usedCodes: [] }

  const used = sumUses(sources)
  const fullyExplained = used === joins && !(needsMore && vanity === 'unverified')
  const usedCodes = fullyExplained ? deleted.map(({ candidate }) => candidate.code) : []

  if (fullyExplained && otherSources.length === 0) {
    return { attribution: certain(onlySource.candidate), credits: [], usedCodes }
  }

  const sharesInviter = otherSources.every(
    ({ candidate }) =>
      candidate.source === onlySource.candidate.source &&
      candidate.inviterId === onlySource.candidate.inviterId,
  )
  const inviterId = fullyExplained && sharesInviter ? onlySource.candidate.inviterId : null

  // More uses than joins means that some uses belong to members outside this batch.
  const liveUsesFit = sumUses(live) <= joins
  const credited = fullyExplained ? mergeByCode([...live, ...deleted]) : liveUsesFit ? live : []

  return {
    attribution: {
      type: 'ambiguous',
      inviterId,
      code: null,
      label: null,
      candidates: sources.map(({ candidate }) => candidate),
    },
    credits: credited.map(({ candidate, uses }) => ({
      scope: inviterId === null ? 'inviter' : 'code',
      candidate,
      amount: uses,
    })),
    usedCodes,
  }
}

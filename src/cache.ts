import type { InviteLike } from './types'

export type CachedInvite = {
  readonly code: string
  readonly uses: number
  readonly inviterId: string | null
  readonly maxUses: number
  readonly expiresTimestamp: number | null
}

/** Uses an invite gained since the previous list. */
export type InviteDelta = {
  readonly invite: CachedInvite
  readonly uses: number
}

type Entry = { readonly invite: CachedInvite; readonly addedAt: number }
type Tombstone = { readonly invite: CachedInvite; readonly deletedAt: number }

/**
 * Converts a fetched invite list.
 * Returns `null` when use counts are missing: Discord serves the list with only
 * View Audit Log, but leaves `uses` out unless the bot also has Manage Guild.
 */
export const readInviteList = (invites: Iterable<InviteLike>) => {
  const list = [...invites]
  if (list.some((invite) => invite.uses === null)) return null
  return list.map(toCachedInvite)
}

export const toCachedInvite = (invite: InviteLike): CachedInvite => ({
  code: invite.code,
  uses: invite.uses ?? 0,
  inviterId: invite.inviterId,
  maxUses: invite.maxUses ?? 0,
  expiresTimestamp: invite.expiresTimestamp,
})

/** Invite snapshot of one guild. Times are passed in so that it stays deterministic. */
export const createInviteCache = ({ tombstoneMs }: { readonly tombstoneMs: number }) => {
  const entries = new Map<string, Entry>()
  const tombstones = new Map<string, Tombstone>()
  let hasBaseline = false
  let vanity: { readonly code: string; readonly uses: number } | null = null

  const dropOldTombstones = (now: number) => {
    for (const [code, { deletedAt }] of tombstones) {
      if (now - deletedAt > tombstoneMs) tombstones.delete(code)
    }
  }

  const bury = (code: string, deletedAt: number) => {
    const entry = entries.get(code)
    if (!entry) return
    entries.delete(code)
    tombstones.set(code, { invite: entry.invite, deletedAt })
  }

  return {
    hasBaseline: () => hasBaseline,
    size: () => entries.size,
    get: (code: string) => entries.get(code)?.invite,

    /** Handles inviteCreate. */
    add: (invite: CachedInvite, now: number) => {
      // The event always reports 0 uses, so a list that was faster than the event must win.
      if (!entries.has(invite.code)) entries.set(invite.code, { invite, addedAt: now })
    },

    /** Handles inviteDelete. The invite stays available as a candidate for `tombstoneMs`. */
    remove: (code: string, now: number) => {
      dropOldTombstones(now)
      bury(code, now)
    },

    /**
     * Replaces the snapshot with a fetched list and returns the uses gained since the last one.
     * Returns `null` for the first list, which has nothing to be compared with.
     */
    sync: (
      list: readonly CachedInvite[],
      { requestedAt, receivedAt }: { readonly requestedAt: number; readonly receivedAt: number },
    ) => {
      dropOldTombstones(receivedAt)

      const deltas = list.flatMap((invite): InviteDelta[] => {
        const known = entries.get(invite.code) ?? tombstones.get(invite.code)
        const uses = invite.uses - (known?.invite.uses ?? 0)
        return uses > 0 ? [{ invite, uses }] : []
      })

      const listedCodes = new Set(list.map((invite) => invite.code))
      for (const [code, { addedAt }] of entries) {
        // An invite created while the request was in flight may be missing from the response.
        if (!listedCodes.has(code) && addedAt < requestedAt) bury(code, receivedAt)
      }

      for (const invite of list) {
        const tombstone = tombstones.get(invite.code)
        if (tombstone && tombstone.deletedAt >= requestedAt) {
          tombstones.set(invite.code, { ...tombstone, invite })
          continue
        }
        tombstones.delete(invite.code)
        const addedAt = entries.get(invite.code)?.addedAt ?? receivedAt
        entries.set(invite.code, { invite, addedAt })
      }

      const isFirstList = !hasBaseline
      hasBaseline = true
      return isFirstList ? null : deltas
    },

    /**
     * Recently deleted invites that `joins` more uses would have exhausted, with those uses.
     * Expired and unlimited invites are left out: their removal does not suggest a join.
     */
    exhaustedBy: (joins: number, now: number) => {
      dropOldTombstones(now)
      return [...tombstones.values()].flatMap(({ invite, deletedAt }): InviteDelta[] => {
        const remaining = invite.maxUses - invite.uses
        const expired = invite.expiresTimestamp !== null && invite.expiresTimestamp <= deletedAt
        return remaining > 0 && remaining <= joins && !expired ? [{ invite, uses: remaining }] : []
      })
    },

    /** Drops tombstones that have explained a join, so that they cannot explain another. */
    forget: (codes: Iterable<string>) => {
      for (const code of codes) tombstones.delete(code)
    },

    /** Returns the vanity uses gained, or `null` without a comparable earlier count. */
    syncVanity: (next: { readonly code: string; readonly uses: number }) => {
      const previous = vanity
      vanity = next
      return previous?.code === next.code ? Math.max(0, next.uses - previous.uses) : null
    },
  }
}

export type InviteCache = ReturnType<typeof createInviteCache>

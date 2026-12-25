import type { InviteEventRecord } from './records'

/** What a store can do. disinv refuses unsupported operations instead of returning wrong results. */
export type StoreCapabilities = {
  /** Data survives a restart. */
  readonly persistent: boolean
  /** Several processes may use the same data at once. */
  readonly multiProcess: boolean
  /** New records are appended, as opposed to rewriting a snapshot. */
  readonly appendOnly: boolean
  /** Records keep their time, so that statistics can be limited to a period. */
  readonly periodQuery: boolean
}

export type StoreSlice = {
  readonly records: readonly InviteEventRecord[]
  /** Pass to the next `load` to receive only newer records. */
  readonly cursor: string
  /** `true` when `records` is the whole log, so that the caller must drop what it had. */
  readonly complete: boolean
}

/** Returns the records to keep, changed where needed. Must not have side effects. */
export type RewriteRecords = (records: readonly InviteEventRecord[]) => readonly InviteEventRecord[]

/**
 * Where the event log is kept. `createStoreTests` from `disinv/testing` checks an implementation.
 * `InviteTracker` calls one method at a time and waits for it.
 *
 * @example
 * const store: InviteStore = {
 *   capabilities: { persistent: true, multiProcess: true, appendOnly: true, periodQuery: true },
 *   load: (guildId, cursor) => db.selectAfter(guildId, cursor),
 *   append: (records) => db.insertIgnoringKnownIds(records),
 *   rewrite: (guildId, transform) => db.replaceInTransaction(guildId, transform),
 *   guildIds: () => db.selectGuildIds(),
 *   close: () => db.close(),
 * }
 */
export type InviteStore<Capabilities extends StoreCapabilities = StoreCapabilities> = {
  readonly capabilities: Capabilities
  /**
   * How long to collect records before `append` is called, for stores that write everything
   * each time. A crash loses the records of this period. Default: 0.
   */
  readonly writeDelayMs?: number
  /** Called by `InviteTracker#start`, so that a wrong path or a damaged file shows up at once. */
  open?(): Promise<void>
  /**
   * Reads the log of one guild in the order in which it was appended.
   * Return the whole log with `complete: true` when there is no cursor or it is no longer valid,
   * for example after records were deleted.
   */
  load(guildId: string, cursor: string | null): Promise<StoreSlice>
  /**
   * Appends records, possibly of several guilds.
   * Must ignore record IDs it already has, because a failed call is repeated.
   */
  append(records: readonly InviteEventRecord[]): Promise<void>
  /**
   * Replaces the log of one guild with what `transform` returns, in the returned order,
   * for deletion, cleanup and import.
   * No `append` may happen in between, and earlier cursors of the guild become invalid.
   * Removed data must really be gone, also from backups.
   */
  rewrite(guildId: string, transform: RewriteRecords): Promise<void>
  /** Guilds that have at least one record. */
  guildIds(): Promise<readonly string[]>
  /** Writes everything that is still buffered and releases resources. */
  close(): Promise<void>
}

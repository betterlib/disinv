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

/**
 * Where the event log is kept.
 *
 * @example
 * const store: InviteStore = {
 *   capabilities: { persistent: true, multiProcess: true, appendOnly: true, periodQuery: true },
 *   load: (guildId, cursor) => db.selectAfter(guildId, cursor),
 *   append: (records) => db.insertIgnoringKnownIds(records),
 *   close: () => db.close(),
 * }
 */
export type InviteStore<Capabilities extends StoreCapabilities = StoreCapabilities> = {
  readonly capabilities: Capabilities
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
  /** Writes everything that is still buffered and releases resources. */
  close(): Promise<void>
}

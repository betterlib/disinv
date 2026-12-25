/** Base class of every error that disinv throws on purpose. */
export class DisinvError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = new.target.name
  }
}

/** A statistics method was called on a tracker with `storage: false`. */
export class StorageDisabledError extends DisinvError {}

/** The store cannot answer the query, see `StoreCapabilities`. */
export class UnsupportedByStoreError extends DisinvError {}

/** The client does not know the guild. */
export class UnknownGuildError extends DisinvError {}

/** The tracker was used after `destroy()`. */
export class TrackerDestroyedError extends DisinvError {}

/** Discord rejected or failed a request. The original error is in `cause`. */
export class DiscordRequestError extends DisinvError {}

/** The store failed to read or write. The original error is in `cause`. */
export class StoreError extends DisinvError {}

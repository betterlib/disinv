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

/** Stored data does not have the expected form. The message names the place. */
export class InvalidRecordError extends DisinvError {}

/** Another process, or another store in this process, is using the file. */
export class StoreLockedError extends DisinvError {}

/** The data was written by a newer version of disinv. */
export class UnsupportedVersionError extends DisinvError {}

/** The running Node.js version has no usable `node:sqlite`. */
export class UnsupportedRuntimeError extends DisinvError {}

import type { InviteEventRecord } from '../records'
import { createFileStore, type FileStoreOptions } from './shared/file-store'
import { createSnapshotFormat, type SnapshotCodec } from './shared/snapshot'
import { FORMAT_VERSION, parseSnapshotContent } from './shared/snapshot-content'

export type JsonStoreOptions = FileStoreOptions & {
  /**
   * How long to collect changes before the file is written. A crash loses the changes of this
   * period. Default: 1000.
   */
  readonly writeDelayMs?: number
}

/** One event per line keeps the file readable and its diffs small. */
const serialize = (records: readonly InviteEventRecord[]) => {
  const events = records.map((record) => `\n    ${JSON.stringify(record)}`).join(',')
  return `{\n  "version": ${FORMAT_VERSION},\n  "events": [${events}${events && '\n  '}]\n}\n`
}

export const jsonCodec: SnapshotCodec = {
  parse: (text) => parseSnapshotContent(JSON.parse(text)),
  serialize,
}

/**
 * Keeps the event log in a JSON file. The whole file is written on each change,
 * so it suits small and medium bots. The previous version is kept as `.bak`.
 *
 * @example
 * new InviteTracker(client, { storage: jsonStore({ path: './invites.json' }) })
 * new InviteTracker(client, { storage: jsonStore({ directory: './invites' }) }) // one file per guild
 */
export const jsonStore = ({ writeDelayMs = 1000, ...options }: JsonStoreOptions) =>
  createFileStore(options, {
    extension: '.json',
    format: createSnapshotFormat(jsonCodec, options.fsync ?? false),
    capabilities: { persistent: true, multiProcess: false, appendOnly: false, periodQuery: true },
    writeDelayMs,
  })

import { InvalidRecordError } from '../errors'
import { parseRecord } from '../parse-record'
import type { AppendCodec } from './shared/append'
import { createAppendFormat } from './shared/append'
import { createFileStore, type FileStoreOptions } from './shared/file-store'
import { assertVersion, FORMAT_VERSION } from './shared/snapshot-content'

export type JsonlStoreOptions = FileStoreOptions

const parseLine = (line: string, number: number): unknown => {
  try {
    return JSON.parse(line)
  } catch (cause) {
    throw new InvalidRecordError(`line ${number}: not valid JSON`, { cause })
  }
}

const isValidJson = (text: string) => {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

export const jsonlCodec: AppendCodec = {
  header: `{"version":${FORMAT_VERSION}}\n`,
  serialize: (records) => records.map((record) => `${JSON.stringify(record)}\n`).join(''),
  parse: (text) => {
    const lastLine = text.slice(text.lastIndexOf('\n') + 1)
    const unfinished = lastLine === '' || isValidJson(lastLine) ? '' : lastLine
    const lines = text
      .slice(0, text.length - unfinished.length)
      .split('\n')
      .map((line, index) => ({ line: line.trim(), number: index + 1 }))
      .filter(({ line }) => line !== '')
    const [header, ...events] = lines
    if (!header) return { records: [], unfinished }

    const content = parseLine(header.line, header.number)
    assertVersion(
      typeof content === 'object' && content !== null && 'version' in content
        ? content.version
        : undefined,
    )
    return {
      records: events.map(({ line, number }) =>
        parseRecord(parseLine(line, number), `line ${number}`),
      ),
      unfinished,
    }
  },
}

/**
 * Keeps the event log in a JSON Lines file. Each event is appended at once,
 * which suits guilds with many joins and loses at most the last line in a crash.
 *
 * @example
 * new InviteTracker(client, { storage: jsonlStore({ path: './invites.jsonl' }) })
 */
export const jsonlStore = (options: JsonlStoreOptions) =>
  createFileStore(options, {
    extension: '.jsonl',
    format: createAppendFormat(jsonlCodec, options.fsync ?? false),
    capabilities: { persistent: true, multiProcess: false, appendOnly: true, periodQuery: true },
    writeDelayMs: 0,
  })

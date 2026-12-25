import { isDeepStrictEqual } from 'node:util'
import {
  applyEdits,
  findNodeAtLocation,
  getNodeValue,
  type Node,
  type ParseError,
  parse,
  parseTree,
  printParseErrorCode,
} from 'jsonc-parser'
import { InvalidRecordError } from '../errors'
import type { InviteEventRecord } from '../records'
import { editJsoncArray } from './shared/edit-jsonc-array'
import { createFileStore, type FileStoreOptions } from './shared/file-store'
import { createSnapshotFormat, type SnapshotCodec } from './shared/snapshot'
import { FORMAT_VERSION, parseSnapshotContent } from './shared/snapshot-content'

export type JsoncStoreOptions = FileStoreOptions & {
  /**
   * How long to collect changes before the file is written. A crash loses the changes of this
   * period. Default: 1000.
   */
  readonly writeDelayMs?: number
  /** Start new files with comments that explain the format. Default: `true`. */
  readonly template?: boolean
}

const TEMPLATE = `// Invite log of disinv. You can edit this file and add comments, also while the bot is running.
// Removing an event also removes the comments above it and on its line.
{
  // Version of this format. Do not change it.
  "version": ${FORMAT_VERSION},
  // Every join, leave and bonus, oldest first. All statistics are calculated from these.
  "events": []
}
`
const PLAIN = `{\n  "version": ${FORMAT_VERSION},\n  "events": []\n}\n`

const parseDocument = (text: string) => {
  const errors: ParseError[] = []
  const root = parseTree(text, errors, { allowTrailingComma: true })
  const [error] = errors
  if (error) {
    const line = text.slice(0, error.offset).split('\n').length
    throw new InvalidRecordError(`line ${line}: ${printParseErrorCode(error.error)}`)
  }
  if (!root) throw new InvalidRecordError('the file is empty')
  return root
}

const findEvents = (root: Node) => {
  const events = findNodeAtLocation(root, ['events'])
  if (events?.type !== 'array') throw new InvalidRecordError('events must be an array')
  return events
}

/** Changes only the fields that differ, so that comments inside of the event stay. */
const updateEvent = (text: string, node: Node, record: InviteEventRecord) => {
  const eventText = text.slice(node.offset, node.offset + node.length)
  if (eventText === JSON.stringify(record)) return eventText
  const previous: Record<string, unknown> = parse(eventText)
  const next: Readonly<Record<string, unknown>> = { ...record }
  const names = [...new Set([...Object.keys(previous), ...Object.keys(next)])]
  const changed = names.filter((name) => !isDeepStrictEqual(previous[name], next[name]))
  if (changed.length === 0) return eventText

  const edits = changed.map((name) => {
    const value = findNodeAtLocation(node, [name])
    if (!value || next[name] === undefined) return null
    return {
      offset: value.offset - node.offset,
      length: value.length,
      content: JSON.stringify(next[name]),
    }
  })
  const replacements = edits.filter((edit) => edit !== null)
  // Added or removed fields change the structure of the event, so it is written anew.
  return replacements.length === edits.length
    ? applyEdits(eventText, replacements)
    : JSON.stringify(record)
}

export const createJsoncCodec = (template: boolean): SnapshotCodec => ({
  parse: (text) => {
    parseDocument(text)
    return parseSnapshotContent(parse(text, [], { allowTrailingComma: true }))
  },
  serialize: (records, current) => {
    const text = current ?? (template ? TEMPLATE : PLAIN)
    const events = findEvents(parseDocument(text))
    const nodes = events.children ?? []
    const sourceById = new Map<unknown, number>()
    for (const [index, node] of nodes.entries()) {
      const idNode = findNodeAtLocation(node, ['id'])
      const id: unknown = idNode && getNodeValue(idNode)
      // Only the first event of an ID counts when somebody copied one.
      if (!sourceById.has(id)) sourceById.set(id, index)
    }
    const items = records.map((record) => {
      const source = sourceById.get(record.id) ?? null
      const node = source === null ? undefined : nodes[source]
      return { source, value: node ? updateEvent(text, node, record) : JSON.stringify(record) }
    })
    return applyEdits(text, [editJsoncArray(text, events, items)])
  },
})

/**
 * Keeps the event log in a JSON file with comments, for people who want to edit it by hand.
 *
 * Comments stay when the file is written. Only the comments of a removed event are lost:
 * those directly above it and those on its line.
 *
 * Every write parses the file again, which blocks the process for some hundred milliseconds
 * at 10,000 events. Use another store for large logs.
 *
 * @example
 * new InviteTracker(client, { storage: jsoncStore({ path: './invites.jsonc' }) })
 */
export const jsoncStore = ({
  writeDelayMs = 1000,
  template = true,
  ...options
}: JsoncStoreOptions) =>
  createFileStore(options, {
    extension: '.jsonc',
    format: createSnapshotFormat(createJsoncCodec(template), options.fsync ?? false),
    capabilities: { persistent: true, multiProcess: false, appendOnly: false, periodQuery: true },
    writeDelayMs,
  })

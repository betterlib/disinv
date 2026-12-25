import { InvalidRecordError } from '../errors'
import { parseRecord, RECORD_FIELDS } from '../parse-record'
import type { InviteEventRecord } from '../records'
import type { AppendCodec } from './shared/append'
import { createAppendFormat } from './shared/append'
import { type Cell, type Delimiter, formatRow, parseRows } from './shared/delimited-text'
import { createFileStore, type FileStoreOptions } from './shared/file-store'

export {
  formatMembersTable,
  formatStatsTable,
  parseMembersTable,
  parseStatsTable,
  type TableOptions,
} from './shared/tables'

export type CsvStoreOptions = FileStoreOptions & {
  /** `"tsv"` separates the columns with tabs. Default: `"csv"`. */
  readonly dialect?: 'csv' | 'tsv'
}

/**
 * `metadata` must stay last. A row that a crash cut off is recognized by its missing columns,
 * and only a cut inside of the last column could go unnoticed.
 */
const COLUMNS = [
  'id',
  'guildId',
  'type',
  'createdAt',
  'userId',
  'inviterId',
  'inviteCode',
  'label',
  'amount',
  'classification',
  'attribution',
  'bot',
  'joinId',
  'batchId',
  'scope',
  'candidates',
  'metadata',
] as const

type Column = (typeof COLUMNS)[number]

const toCell = (value: unknown): Cell => {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return value
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

const toRow = (record: InviteEventRecord) => {
  const values: Partial<Record<Column, unknown>> = record
  return COLUMNS.map((column) => toCell(values[column]))
}

const INTEGER = /^-?\d+$/

const parseCell = (column: Column, cell: string): unknown => {
  switch (column) {
    case 'createdAt':
    case 'amount':
      // Leave invalid text alone, so that the check of the record reports it.
      return INTEGER.test(cell) ? Number(cell) : cell
    case 'bot':
      return cell === 'true' || (cell === 'false' ? false : cell)
    case 'candidates':
    case 'metadata':
      return JSON.parse(cell)
    default:
      return cell
  }
}

const parseRow = (cells: readonly Cell[], place: string) => {
  if (cells.length !== COLUMNS.length) {
    throw new InvalidRecordError(
      `${place}: expected ${COLUMNS.length} columns, found ${cells.length}`,
    )
  }
  const type = cells[COLUMNS.indexOf('type')] ?? ''
  const fields = Object.hasOwn(RECORD_FIELDS, type)
    ? RECORD_FIELDS[type as InviteEventRecord['type']]
    : {}
  const entries = COLUMNS.flatMap((column, index) => {
    const cell = cells[index] ?? null
    // An empty cell means null for a column of this type, and no value for any other column.
    if (cell === null) return Object.hasOwn(fields, column) ? [[column, null]] : []
    try {
      return [[column, parseCell(column, cell)]]
    } catch (cause) {
      throw new InvalidRecordError(`${place}: ${column} is not valid JSON`, { cause })
    }
  })
  return parseRecord(Object.fromEntries(entries), place)
}

const isValidRow = (cells: readonly Cell[]) => {
  try {
    parseRow(cells, '')
    return true
  } catch {
    return false
  }
}

export const createCsvCodec = (delimiter: Delimiter): AppendCodec => {
  const header = formatRow(COLUMNS, delimiter)
  return {
    header,
    serialize: (records) => records.map((record) => formatRow(toRow(record), delimiter)).join(''),
    parse: (text) => {
      const { rows, openQuoteAt } = parseRows(text, delimiter)
      const [headerRow, ...dataRows] = rows
      if (headerRow?.cells.join() !== COLUMNS.join()) {
        throw new InvalidRecordError(`line 1: expected the columns ${COLUMNS.join(', ')}`)
      }
      const lastRow = dataRows.at(-1)
      const lastRowIsCut =
        openQuoteAt === null && !text.endsWith('\n') && lastRow && !isValidRow(lastRow.cells)
      const unfinishedAt = lastRowIsCut ? lastRow.start : (openQuoteAt ?? text.length)
      return {
        records: dataRows
          // Spreadsheet programs may add empty lines at the end.
          .filter(({ start, cells }) => start < unfinishedAt && cells.some((cell) => cell !== null))
          .map(({ cells, line }) => parseRow(cells, `line ${line}`)),
        unfinished: text.slice(unfinishedAt),
      }
    },
  }
}

/**
 * Keeps the event log in a CSV or TSV file with one row per event, which is appended at once.
 *
 * Do not save this file from a spreadsheet program: most of them round long IDs.
 * Import the ID columns as text, or use a table export instead.
 *
 * @example
 * new InviteTracker(client, { storage: csvStore({ path: './invites.csv' }) })
 * new InviteTracker(client, { storage: csvStore({ path: './invites.tsv', dialect: 'tsv' }) })
 */
export const csvStore = ({ dialect = 'csv', ...options }: CsvStoreOptions) =>
  createFileStore(options, {
    extension: `.${dialect}`,
    format: createAppendFormat(
      createCsvCodec(dialect === 'csv' ? ',' : '\t'),
      options.fsync ?? false,
    ),
    capabilities: { persistent: true, multiProcess: false, appendOnly: true, periodQuery: true },
    writeDelayMs: 0,
  })

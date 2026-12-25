import { createHash } from 'node:crypto'
import { InvalidRecordError } from '../../errors'
import { parseRecord } from '../../parse-record'
import type { InviteEventRecord } from '../../records'
import { deriveMembers, type LeaderboardEntry } from '../../stats'
import { type Cell, formatRow, parseRows } from './delimited-text'
import { FORMAT_VERSION } from './snapshot-content'

export type TableOptions = {
  /** `"tsv"` separates the columns with tabs. Default: `"csv"`. */
  readonly dialect?: 'csv' | 'tsv'
}

type EventData = { readonly version: 1; readonly events: readonly InviteEventRecord[] }

const STATS_COLUMNS = [
  'guildId',
  'userId',
  'total',
  'regular',
  'left',
  'fake',
  'bonus',
  'unresolved',
] as const

const MEMBER_COLUMNS = [
  'guildId',
  'userId',
  'joinedAt',
  'leftAt',
  'status',
  'inviterId',
  'inviteCode',
  'label',
  'attribution',
  'bot',
] as const

const delimiterOf = ({ dialect = 'csv' }: TableOptions) => (dialect === 'csv' ? ',' : '\t')

// Spreadsheet programs run cells that start with these characters as formulas. Apostrophes in
// front of them are doubled up as well, so that reading the table back gives the same label.
const FORMULA_START = /^'*[=+\-@\t\r]/
const protectFormula = (text: string) => (FORMULA_START.test(text) ? `'${text}` : text)
const unprotectFormula = (text: string) =>
  text.startsWith("'") && FORMULA_START.test(text) ? text.slice(1) : text

/** The same row always gets the same ID, so that importing a table twice changes nothing. */
const createRowId = (...parts: readonly string[]) =>
  `table-${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 26)}`

const readTable = <Column extends string>(
  text: string,
  columns: readonly Column[],
  required: readonly Column[],
  options: TableOptions,
) => {
  const { rows, openQuoteAt } = parseRows(text.replace(/^\uFEFF/, ''), delimiterOf(options))
  if (openQuoteAt !== null) throw new InvalidRecordError('a quoted value is never closed')
  const [headerRow, ...dataRows] = rows
  const header = headerRow?.cells ?? []
  const unknown = header.find((name) => !columns.includes(name as Column))
  if (unknown !== undefined) {
    throw new InvalidRecordError(
      `line 1: unknown column ${unknown}, expected ${columns.join(', ')}`,
    )
  }
  const missing = required.find((name) => !header.includes(name))
  if (missing) throw new InvalidRecordError(`line 1: the column ${missing} is missing`)
  if (new Set(header).size < header.length) {
    throw new InvalidRecordError('line 1: a column appears twice')
  }

  return dataRows
    .filter(({ cells }) => cells.some((cell) => cell !== null))
    .map(({ cells, line }) => {
      if (cells.length !== header.length) {
        throw new InvalidRecordError(
          `line ${line}: expected ${header.length} columns, found ${cells.length}`,
        )
      }
      const read = (column: Column): Cell => cells[header.indexOf(column)] ?? null
      return {
        place: `line ${line}`,
        read,
        require: (column: Column) => {
          const cell = read(column)
          if (cell === null) throw new InvalidRecordError(`line ${line}: ${column} is empty`)
          return cell
        },
      }
    })
}

const SNOWFLAKE = /^\d{1,20}$/

/** Spreadsheet programs turn long IDs into values such as `1.23457E+17`. */
const assertSnowflake = (id: string, column: string, place: string) => {
  if (SNOWFLAKE.test(id)) return id
  throw new InvalidRecordError(`${place}: ${column} is not a Discord ID: ${id}`)
}

const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/

const parseTime = (text: string, column: string, place: string) => {
  const time = ISO_TIME.test(text) ? Date.parse(text) : Number.NaN
  if (!Number.isNaN(time)) return time
  throw new InvalidRecordError(
    `${place}: ${column} must be a time such as 2026-12-25T09:00:00Z: ${text}`,
  )
}

/**
 * Formats a leaderboard as a table for spreadsheet programs.
 *
 * @example
 * const entries = await tracker.fetchLeaderboard(guildId, { limit: Infinity })
 * await writeFile('stats.csv', formatStatsTable(guildId, entries))
 */
export const formatStatsTable = (
  guildId: string,
  entries: readonly LeaderboardEntry[],
  options: TableOptions = {},
) =>
  [
    STATS_COLUMNS,
    ...entries.map((entry) => {
      const values = { guildId, ...entry }
      return STATS_COLUMNS.map((column) => String(values[column]))
    }),
  ]
    .map((cells) => formatRow(cells, delimiterOf(options)))
    .join('')

/**
 * Reads a table with the columns `guildId`, `userId` and `total` for `importData`, for example
 * to start with the numbers of another bot. A table cannot tell who was invited, so each total
 * becomes a bonus. The other columns of `formatStatsTable` are allowed and ignored.
 *
 * @example
 * await tracker.importData(parseStatsTable(await readFile('stats.csv', 'utf8')))
 */
export const parseStatsTable = (text: string, options: TableOptions = {}): EventData => {
  const createdAt = Date.now()
  const rows = readTable(text, STATS_COLUMNS, ['guildId', 'userId', 'total'], options)
  const events = rows.map(({ place, require }) => {
    const guildId = assertSnowflake(require('guildId'), 'guildId', place)
    const userId = assertSnowflake(require('userId'), 'userId', place)
    const total = require('total')
    if (!/^-?\d+$/.test(total)) {
      throw new InvalidRecordError(`${place}: total must be an integer: ${total}`)
    }
    const id = createRowId('stats', guildId, userId, total)
    return parseRecord(
      { id, guildId, createdAt, type: 'bonus', userId, amount: Number(total) },
      place,
    )
  })
  return { version: FORMAT_VERSION, events }
}

/**
 * Formats who joined through which invite as a table, one row per member with their latest join.
 * Times are in UTC.
 *
 * @example
 * await writeFile('members.csv', formatMembersTable(await tracker.exportData({ guildId })))
 */
export const formatMembersTable = (
  { events }: { readonly events: readonly InviteEventRecord[] },
  options: TableOptions = {},
) => {
  const eventsByGuild = new Map<string, InviteEventRecord[]>()
  for (const event of events) {
    const group = eventsByGuild.get(event.guildId)
    if (group) group.push(event)
    else eventsByGuild.set(event.guildId, [event])
  }
  const members = [...eventsByGuild.values()].flatMap(deriveMembers)
  const rows = members.map(({ record, status, leftAt }) => {
    const cells: Record<(typeof MEMBER_COLUMNS)[number], Cell> = {
      guildId: record.guildId,
      userId: record.userId,
      joinedAt: new Date(record.createdAt).toISOString(),
      leftAt: leftAt === null ? null : new Date(leftAt).toISOString(),
      status,
      inviterId: record.inviterId,
      inviteCode: record.inviteCode,
      label: record.label === null ? null : protectFormula(record.label),
      attribution: record.attribution,
      bot: String(record.bot),
    }
    return MEMBER_COLUMNS.map((column) => cells[column])
  })
  return [MEMBER_COLUMNS, ...rows].map((cells) => formatRow(cells, delimiterOf(options))).join('')
}

/**
 * Reads a table of members for `importData`. Only `guildId`, `userId` and `joinedAt` are
 * required. The candidates of ambiguous joins are not part of the table, so use `exportData`
 * for backups.
 *
 * @example
 * await tracker.importData(parseMembersTable(await readFile('members.csv', 'utf8')))
 */
export const parseMembersTable = (text: string, options: TableOptions = {}): EventData => {
  const rows = readTable(text, MEMBER_COLUMNS, ['guildId', 'userId', 'joinedAt'], options)
  const events = rows.flatMap(({ place, read, require }) => {
    const guildId = assertSnowflake(require('guildId'), 'guildId', place)
    const userId = assertSnowflake(require('userId'), 'userId', place)
    const joinedAt = parseTime(require('joinedAt'), 'joinedAt', place)
    const inviterId = read('inviterId')
    const label = read('label')
    const status = read('status') ?? 'regular'
    if (!['regular', 'left', 'fake'].includes(status)) {
      throw new InvalidRecordError(`${place}: status must be regular, left or fake: ${status}`)
    }
    const bot = read('bot') ?? 'false'
    if (bot !== 'true' && bot !== 'false') {
      throw new InvalidRecordError(`${place}: bot must be true or false: ${bot}`)
    }

    const joinId = createRowId('join', guildId, userId, String(joinedAt))
    const join = parseRecord(
      {
        id: joinId,
        guildId,
        createdAt: joinedAt,
        type: 'join',
        userId,
        bot: bot === 'true',
        attribution: read('attribution') ?? (inviterId === null ? 'unknown' : 'normal'),
        inviterId: inviterId && assertSnowflake(inviterId, 'inviterId', place),
        inviteCode: read('inviteCode'),
        label: label && unprotectFormula(label),
        classification: status === 'fake' ? 'fake' : 'regular',
        candidates: [],
        batchId: null,
      },
      place,
    )
    const leftAt = read('leftAt')
    if (leftAt === null && status !== 'left') return [join]
    const leave: InviteEventRecord = {
      id: createRowId('leave', joinId),
      guildId,
      createdAt: leftAt === null ? joinedAt : parseTime(leftAt, 'leftAt', place),
      type: 'leave',
      userId,
      joinId,
    }
    return [join, leave]
  })
  // The log must be in the order of time, but the rows of a table can be sorted by anything.
  return { version: FORMAT_VERSION, events: events.sort((a, b) => a.createdAt - b.createdAt) }
}

import { existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { InvalidRecordError, UnsupportedRuntimeError, UnsupportedVersionError } from '../../errors'
import { parseRecord } from '../../parse-record'

export type SqliteRow = Record<string, unknown>

/** The parts of a `node:sqlite` or `better-sqlite3` database that disinv uses. */
export type SqliteDatabase = {
  exec(sql: string): unknown
  prepare(sql: string): {
    run(...values: (string | number)[]): unknown
    get(...values: (string | number)[]): unknown
    all(...values: (string | number)[]): unknown[]
  }
  close(): unknown
}

type SqliteModule = Partial<
  Record<
    'Database' | 'DatabaseSync',
    new (
      path: string,
      options?: { readOnly: boolean },
    ) => SqliteDatabase
  >
>

export const SCHEMA_VERSION = 1

const loadDatabaseClass = () => {
  // A normal import would fail with an unclear error before this module could explain it.
  const sqlite = process.getBuiltinModule?.('node:sqlite') as SqliteModule | undefined
  // Newer Node.js versions renamed DatabaseSync to Database.
  const Database = sqlite?.Database ?? sqlite?.DatabaseSync
  if (!Database) {
    throw new UnsupportedRuntimeError(
      `The SQLite store needs Node.js 22.13 or newer, this is ${process.version}. Update Node.js, or pass an open better-sqlite3 database as { database }.`,
    )
  }
  return Database
}

export const openDatabase = (path: string) => {
  const Database = loadDatabaseClass()
  if (path === ':memory:') return new Database(path)
  const absolutePath = resolve(path)
  mkdirSync(dirname(absolutePath), { recursive: true })
  return new Database(absolutePath)
}

export const hasSchema = (database: SqliteDatabase) =>
  database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'disinv_meta'")
    .get() !== undefined

export const assertSchemaVersion = (database: SqliteDatabase) => {
  const { version } = database.prepare('SELECT version FROM disinv_meta').get() as SqliteRow
  if (version === SCHEMA_VERSION) return
  throw new UnsupportedVersionError(
    `The database has version ${version}, but this version of disinv supports ${SCHEMA_VERSION}.`,
  )
}

/** Reads every record without changing the data, unlike a store, which creates its tables. */
export const readDatabase = (path: string) => {
  const Database = loadDatabaseClass()
  const absolutePath = resolve(path)
  // A read-only connection leaves an empty `-wal` file behind when there was none before.
  const readOnly = existsSync(`${absolutePath}-wal`)
  const database = new Database(absolutePath, { readOnly })
  try {
    if (!hasSchema(database)) throw new InvalidRecordError('the database is not from disinv')
    assertSchemaVersion(database)
    const rows = database.prepare('SELECT id, record FROM disinv_events ORDER BY position').all()
    return (rows as SqliteRow[]).map(({ id, record }) =>
      parseRecord(JSON.parse(String(record)), `event ${id}`),
    )
  } finally {
    database.close()
  }
}

import { parseRecord } from '../parse-record'
import type { InviteStore } from '../store'
import {
  assertSchemaVersion,
  hasSchema,
  openDatabase,
  SCHEMA_VERSION,
  type SqliteDatabase,
  type SqliteRow,
} from './shared/sqlite-database'

export type { SqliteDatabase } from './shared/sqlite-database'

export type SqliteStoreOptions =
  | {
      /** Path of the database file, or `":memory:"`. */
      readonly path: string
      readonly database?: never
    }
  | {
      /** An open database, for example from `better-sqlite3`. `destroy()` closes it. */
      readonly database: SqliteDatabase
      readonly path?: never
    }

const SCHEMA = `
  CREATE TABLE disinv_events (
    position INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    guild_id TEXT NOT NULL,
    record TEXT NOT NULL
  );
  CREATE INDEX disinv_events_by_guild ON disinv_events (guild_id, position);
  CREATE TABLE disinv_rewrites (
    guild_id TEXT PRIMARY KEY,
    count INTEGER NOT NULL
  );
  CREATE TABLE disinv_meta (version INTEGER NOT NULL);
  INSERT INTO disinv_meta VALUES (${SCHEMA_VERSION});
`

/**
 * Keeps the event log in an SQLite database. Several processes can use the same file,
 * for example shards or a dashboard. Needs Node.js 22.13 or newer.
 *
 * @example
 * new InviteTracker(client, { storage: sqliteStore({ path: './invites.db' }) })
 */
export const sqliteStore = (options: SqliteStoreOptions) => {
  const database = options.database ?? openDatabase(options.path)

  const transaction = <Result>(task: () => Result) => {
    // IMMEDIATE takes the write lock first. Otherwise two processes that both read and then write
    // would fail instead of waiting for each other.
    database.exec('BEGIN IMMEDIATE')
    try {
      const result = task()
      database.exec('COMMIT')
      return result
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
  }

  const migrate = () => {
    if (hasSchema(database)) assertSchemaVersion(database)
    else database.exec(SCHEMA)
  }

  const prepareAll = () => ({
    insert: database.prepare(
      'INSERT INTO disinv_events (id, guild_id, record) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING',
    ),
    select: database.prepare(
      'SELECT position, id, record FROM disinv_events WHERE guild_id = ? AND position > ? ORDER BY position',
    ),
    remove: database.prepare('DELETE FROM disinv_events WHERE guild_id = ?'),
    selectRewrites: database.prepare('SELECT count FROM disinv_rewrites WHERE guild_id = ?'),
    countRewrite: database.prepare(
      'INSERT INTO disinv_rewrites VALUES (?, 1) ON CONFLICT (guild_id) DO UPDATE SET count = count + 1',
    ),
    selectGuilds: database.prepare('SELECT DISTINCT guild_id FROM disinv_events'),
  })

  const open = () => {
    try {
      database.exec('PRAGMA busy_timeout = 5000')
      database.exec('PRAGMA journal_mode = WAL')
      // Overwrites deleted records, so that removed personal data does not stay in the file.
      database.exec('PRAGMA secure_delete = ON')
      transaction(migrate)
      return prepareAll()
    } catch (error) {
      database.close()
      throw error
    }
  }
  const statements = open()

  const readAfter = (guildId: string, position: number) => {
    const rows = statements.select.all(guildId, position) as SqliteRow[]
    return {
      records: rows.map(({ id, record }) => parseRecord(JSON.parse(String(record)), `event ${id}`)),
      lastPosition: Number(rows.at(-1)?.position ?? position),
    }
  }

  const readRewriteCount = (guildId: string) => {
    const row = statements.selectRewrites.get(guildId) as SqliteRow | undefined
    return String(row?.count ?? 0)
  }

  return {
    capabilities: {
      persistent: true,
      multiProcess: true,
      appendOnly: true,
      periodQuery: true,
    },

    load: async (guildId, cursor) => {
      const read = () => {
        const rewriteCount = readRewriteCount(guildId)
        const [cursorCount, position] = (cursor ?? '').split(':')
        const isCurrent = cursorCount === rewriteCount
        const { records, lastPosition } = readAfter(guildId, isCurrent ? Number(position) : 0)
        return { records, cursor: `${rewriteCount}:${lastPosition}`, complete: !isCurrent }
      }
      // Both queries must see the same state, or a rewrite in between could be missed.
      database.exec('BEGIN')
      try {
        return read()
      } finally {
        database.exec('COMMIT')
      }
    },

    append: async (records) => {
      transaction(() => {
        for (const record of records) {
          statements.insert.run(record.id, record.guildId, JSON.stringify(record))
        }
      })
    },

    rewrite: async (guildId, transform) => {
      transaction(() => {
        const next = transform(readAfter(guildId, 0).records)
        statements.remove.run(guildId)
        for (const record of next) {
          statements.insert.run(record.id, record.guildId, JSON.stringify(record))
        }
        statements.countRewrite.run(guildId)
      })
      // The log would keep the removed records until SQLite happens to overwrite it.
      database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    },

    guildIds: async () =>
      (statements.selectGuilds.all() as SqliteRow[]).map(({ guild_id }) => String(guild_id)),

    close: async () => {
      database.close()
    },
  } as const satisfies InviteStore
}

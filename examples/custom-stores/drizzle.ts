/**
 * Keeps the event log in PostgreSQL with Drizzle ORM. Export the two tables from your schema,
 * so that Drizzle Kit creates them. For MySQL, use the column types of `drizzle-orm/mysql-core`
 * and replace `onConflictDoNothing` and `onConflictDoUpdate`, which it does not have.
 *
 * Several processes may use the database as long as only one of them writes to each guild,
 * which is the case with sharding.
 */
import type { InviteEventRecord, InviteStore } from 'disinv'
import { and, asc, eq, gt, sql } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { bigserial, index, integer, pgTable, text } from 'drizzle-orm/pg-core'

export const inviteEvents = pgTable(
  'invite_events',
  {
    position: bigserial({ mode: 'number' }).primaryKey(),
    id: text().notNull().unique(),
    guildId: text('guild_id').notNull(),
    // Not jsonb, which refuses some characters that JSON allows.
    record: text().notNull(),
  },
  (table) => [index('invite_events_by_guild').on(table.guildId, table.position)],
)

export const inviteRewrites = pgTable('invite_rewrites', {
  guildId: text('guild_id').primaryKey(),
  count: integer().notNull(),
})

type Transaction = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0]

/** PostgreSQL accepts at most 65535 parameters per statement. */
const ROWS_PER_INSERT = 1000

const insert = async (database: Transaction, records: readonly InviteEventRecord[]) => {
  for (let start = 0; start < records.length; start += ROWS_PER_INSERT) {
    const rows = records.slice(start, start + ROWS_PER_INSERT).map((record) => ({
      id: record.id,
      guildId: record.guildId,
      record: JSON.stringify(record),
    }))
    await database.insert(inviteEvents).values(rows).onConflictDoNothing()
  }
}

const readAfter = async (database: Transaction, guildId: string, position: number) => {
  const rows = await database
    .select({ position: inviteEvents.position, record: inviteEvents.record })
    .from(inviteEvents)
    .where(and(eq(inviteEvents.guildId, guildId), gt(inviteEvents.position, position)))
    .orderBy(asc(inviteEvents.position))
  return {
    records: rows.map(({ record }): InviteEventRecord => JSON.parse(record)),
    lastPosition: rows.at(-1)?.position ?? position,
  }
}

export const drizzleStore = (database: NodePgDatabase) =>
  ({
    capabilities: { persistent: true, multiProcess: true, appendOnly: true, periodQuery: true },

    load: (guildId, cursor) =>
      database.transaction(
        async (transaction) => {
          // Positions change when a guild is rewritten, so the cursor also names the rewrite.
          const [rewrite] = await transaction
            .select({ count: inviteRewrites.count })
            .from(inviteRewrites)
            .where(eq(inviteRewrites.guildId, guildId))
          const count = String(rewrite?.count ?? 0)
          const [cursorCount, position] = (cursor ?? '').split(':')
          const isCurrent = cursorCount === count
          const { records, lastPosition } = await readAfter(
            transaction,
            guildId,
            isCurrent ? Number(position) : 0,
          )
          return { records, cursor: `${count}:${lastPosition}`, complete: !isCurrent }
        },
        // Both queries must see the same state, even if another process rewrites the guild.
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      ),

    append: (records) => database.transaction((transaction) => insert(transaction, records)),

    rewrite: (guildId, transform) =>
      database.transaction(async (transaction) => {
        const { records } = await readAfter(transaction, guildId, 0)
        const next = transform(records)
        await transaction.delete(inviteEvents).where(eq(inviteEvents.guildId, guildId))
        await insert(transaction, next)
        await transaction
          .insert(inviteRewrites)
          .values({ guildId, count: 1 })
          .onConflictDoUpdate({
            target: inviteRewrites.guildId,
            set: { count: sql`${inviteRewrites.count} + 1` },
          })
      }),

    guildIds: async () => {
      const rows = await database
        .selectDistinct({ guildId: inviteEvents.guildId })
        .from(inviteEvents)
      return rows.map(({ guildId }) => guildId)
    },

    // Drizzle does not own the connection. End your pool after `tracker.destroy()`.
    close: async () => {},
  }) as const satisfies InviteStore

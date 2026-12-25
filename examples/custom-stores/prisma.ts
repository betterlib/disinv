/**
 * Keeps the event log in any database that Prisma supports. Add these models to your schema:
 *
 *   model InviteEvent {
 *     position Int    @id @default(autoincrement())
 *     id       String @unique
 *     guildId  String
 *     record   String
 *     @@index([guildId, position])
 *   }
 *
 *   model InviteRewrite {
 *     guildId String @id
 *     count   Int
 *   }
 *
 * Several processes may use the database as long as only one of them writes to each guild,
 * which is the case with sharding.
 */
import type { InviteEventRecord, InviteStore } from 'disinv'
// The output path of the generator in your schema.
import type { Prisma, PrismaClient } from './generated/prisma/client'

const toRow = (record: InviteEventRecord) => ({
  id: record.id,
  guildId: record.guildId,
  record: JSON.stringify(record),
})

const readAfter = async (database: Prisma.TransactionClient, guildId: string, position: number) => {
  const rows = await database.inviteEvent.findMany({
    where: { guildId, position: { gt: position } },
    orderBy: { position: 'asc' },
  })
  return {
    records: rows.map(({ record }): InviteEventRecord => JSON.parse(record)),
    lastPosition: rows.at(-1)?.position ?? position,
  }
}

export const prismaStore = (prisma: PrismaClient) =>
  ({
    capabilities: { persistent: true, multiProcess: true, appendOnly: true, periodQuery: true },

    load: (guildId, cursor) =>
      prisma.$transaction(async (database) => {
        // Positions change when a guild is rewritten, so the cursor also names the rewrite.
        const rewrite = await database.inviteRewrite.findUnique({ where: { guildId } })
        const count = String(rewrite?.count ?? 0)
        const [cursorCount, position] = (cursor ?? '').split(':')
        const isCurrent = cursorCount === count
        const { records, lastPosition } = await readAfter(
          database,
          guildId,
          isCurrent ? Number(position) : 0,
        )
        return { records, cursor: `${count}:${lastPosition}`, complete: !isCurrent }
      }),

    append: (records) =>
      prisma.$transaction(async (database) => {
        // `skipDuplicates` would be shorter, but not every database supports it.
        const rows = new Map(records.map((record) => [record.id, toRow(record)]))
        const known = await database.inviteEvent.findMany({
          where: { id: { in: [...rows.keys()] } },
          select: { id: true },
        })
        for (const { id } of known) rows.delete(id)
        await database.inviteEvent.createMany({ data: [...rows.values()] })
      }),

    rewrite: (guildId, transform) =>
      prisma.$transaction(async (database) => {
        const { records } = await readAfter(database, guildId, 0)
        const next = transform(records)
        await database.inviteEvent.deleteMany({ where: { guildId } })
        await database.inviteEvent.createMany({ data: next.map(toRow) })
        await database.inviteRewrite.upsert({
          where: { guildId },
          create: { guildId, count: 1 },
          update: { count: { increment: 1 } },
        })
      }),

    guildIds: async () => {
      const rows = await prisma.inviteEvent.findMany({
        distinct: ['guildId'],
        select: { guildId: true },
      })
      return rows.map(({ guildId }) => guildId)
    },

    close: () => prisma.$disconnect(),
  }) as const satisfies InviteStore

/**
 * Keeps the event log in MongoDB with Mongoose.
 *
 * Transactions need a replica set or a sharded cluster, as on MongoDB Atlas. Several processes
 * may use the database as long as only one of them writes to each guild, which is the case
 * with sharding.
 */
import type { InviteEventRecord, InviteStore } from 'disinv'
import { type ClientSession, type Connection, Schema } from 'mongoose'

type EventDocument = {
  _id: string
  guildId: string
  position: number
  record: InviteEventRecord
}
type GuildDocument = { _id: string; lastPosition: number; rewrites: number }

const eventSchema = new Schema<EventDocument>(
  { _id: String, guildId: String, position: Number, record: Schema.Types.Mixed },
  // Without this, Mongoose removes empty objects from `metadata`.
  { versionKey: false, minimize: false },
).index({ guildId: 1, position: 1 })

const guildSchema = new Schema<GuildDocument>(
  { _id: String, lastPosition: Number, rewrites: Number },
  { versionKey: false },
)

export const mongooseStore = (connection: Connection) => {
  const events = connection.model('InviteEvent', eventSchema)
  const guilds = connection.model('InviteGuild', guildSchema)

  const readAfter = async (guildId: string, position: number, session: ClientSession) => {
    const documents = await events
      .find({ guildId, position: { $gt: position } })
      .sort({ position: 1 })
      .session(session)
      .lean()
    return documents.map(({ record }) => record)
  }

  const insert = async (
    guildId: string,
    records: readonly InviteEventRecord[],
    rewrites: 0 | 1,
    session: ClientSession,
  ) => {
    const guild = await guilds.findByIdAndUpdate(
      guildId,
      { $inc: { lastPosition: records.length, rewrites } },
      { upsert: true, returnDocument: 'after', session },
    )
    const start = guild.lastPosition - records.length + 1
    await events.insertMany(
      records.map((record, index) => ({
        _id: record.id,
        guildId,
        position: start + index,
        record,
      })),
      { session },
    )
  }

  return {
    capabilities: { persistent: true, multiProcess: true, appendOnly: true, periodQuery: true },

    // Mongoose creates collections and indexes in the background otherwise, which conflicts
    // with the first transaction.
    open: async () => {
      await Promise.all([events.init(), guilds.init()])
    },

    load: (guildId, cursor) =>
      connection.transaction(async (session) => {
        const guild = await guilds.findById(guildId).session(session).lean()
        const rewrites = String(guild?.rewrites ?? 0)
        const [cursorRewrites, position] = (cursor ?? '').split(':')
        const isCurrent = cursorRewrites === rewrites
        return {
          records: await readAfter(guildId, isCurrent ? Number(position) : 0, session),
          cursor: `${rewrites}:${guild?.lastPosition ?? 0}`,
          complete: !isCurrent,
        }
      }),

    append: async (records) => {
      await connection.transaction(async (session) => {
        const added = new Map(records.map((record) => [record.id, record]))
        const known = await events.find({ _id: [...added.keys()] }, { _id: 1 }, { session }).lean()
        for (const { _id } of known) added.delete(_id)
        const remaining = [...added.values()]
        for (const guildId of new Set(remaining.map((record) => record.guildId))) {
          const group = remaining.filter((record) => record.guildId === guildId)
          await insert(guildId, group, 0, session)
        }
      })
    },

    rewrite: async (guildId, transform) => {
      await connection.transaction(async (session) => {
        const next = transform(await readAfter(guildId, 0, session))
        await events.deleteMany({ guildId }, { session })
        await insert(guildId, next, 1, session)
      })
    },

    guildIds: () => events.distinct('guildId').exec(),

    close: () => connection.close(),
  } as const satisfies InviteStore
}

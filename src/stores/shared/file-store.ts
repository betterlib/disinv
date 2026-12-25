import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { InviteEventRecord } from '../../records'
import { createSerialQueue } from '../../serial-queue'
import type { InviteStore, StoreCapabilities } from '../../store'
import { hasErrorCode } from './error-code'
import { createRecordFile, type RecordFile, type RecordFileFormat } from './record-file'

/** Where a file store keeps its data. */
export type FileStoreOptions = (
  | {
      /** One file for all guilds. */
      readonly path: string
      readonly directory?: never
    }
  | {
      /** A directory with one file per guild, for example to share it between shards. */
      readonly directory: string
      readonly path?: never
    }
) & {
  /** Wait until the disk has the data. Safer on power loss, but slower. Default: `false`. */
  readonly fsync?: boolean
}

const SNOWFLAKE = /^\d{1,20}$/

const groupByGuild = (records: readonly InviteEventRecord[]) => {
  const groups = new Map<string, InviteEventRecord[]>()
  for (const record of records) {
    const group = groups.get(record.guildId)
    if (group) group.push(record)
    else groups.set(record.guildId, [record])
  }
  return groups
}

const createSingleFile = (path: string, format: RecordFileFormat) => createRecordFile(path, format)

const createGuildFiles = (directory: string, extension: string, format: RecordFileFormat) => {
  const files = new Map<string, RecordFile>()

  const fileOf = (guildId: string) => {
    // The ID becomes a file name, so anything else could point outside of the directory.
    if (!SNOWFLAKE.test(guildId)) {
      throw new RangeError(`Invalid guild ID: ${JSON.stringify(guildId)}`)
    }
    const existing = files.get(guildId)
    if (existing) return existing
    const file = createRecordFile(join(directory, `${guildId}${extension}`), format)
    files.set(guildId, file)
    return file
  }

  const listFiles = async () => {
    try {
      return await readdir(directory)
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) return []
      throw error
    }
  }

  return {
    // Each file is opened when its guild is first used, because other shards own the rest.
    open: async () => {},
    load: async (guildId, cursor) => fileOf(guildId).load(guildId, cursor),
    append: async (records) => {
      for (const [guildId, group] of groupByGuild(records)) await fileOf(guildId).append(group)
    },
    rewrite: async (guildId, transform) => fileOf(guildId).rewrite(guildId, transform),
    guildIds: async () =>
      (await listFiles())
        .filter((name) => name.endsWith(extension))
        .map((name) => name.slice(0, -extension.length))
        .filter((name) => SNOWFLAKE.test(name)),
    close: async () => {
      for (const file of files.values()) await file.close()
    },
  } satisfies RecordFile
}

/** Builds a store from a file format. Operations run one after another. */
export const createFileStore = <const Capabilities extends StoreCapabilities>(
  options: FileStoreOptions,
  {
    extension,
    format,
    capabilities,
    writeDelayMs,
  }: {
    readonly extension: string
    readonly format: RecordFileFormat
    readonly capabilities: Capabilities
    readonly writeDelayMs: number
  },
) => {
  const files: RecordFile =
    options.path === undefined
      ? createGuildFiles(resolve(options.directory), extension, format)
      : createSingleFile(resolve(options.path), format)
  const enqueue = createSerialQueue()

  return {
    capabilities,
    writeDelayMs,
    open: () => enqueue(() => files.open()),
    load: (guildId, cursor) => enqueue(() => files.load(guildId, cursor)),
    append: (records) => enqueue(() => files.append(records)),
    rewrite: (guildId, transform) => enqueue(() => files.rewrite(guildId, transform)),
    guildIds: () => enqueue(() => files.guildIds()),
    close: () => enqueue(() => files.close()),
  } satisfies InviteStore<Capabilities>
}

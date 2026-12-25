import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { InviteEventRecord } from '../../records'
import type { RewriteRecords, StoreSlice } from '../../store'
import { readFingerprint } from './file'
import { acquireLock } from './lock-file'
import { createRecordIndex, type RecordIndex, rewriteGuildRecords } from './record-index'

/** How one kind of file is read and written. All paths refer to the same file. */
export type RecordFileFormat = {
  /**
   * Returns the records of the file, none when it does not exist yet.
   * Without `repair`, a damaged file is refused and left alone: somebody may be editing it.
   */
  read(path: string, options: { readonly repair: boolean }): Promise<readonly InviteEventRecord[]>
  /** Adds records to a file whose current content is `existing`. */
  add(
    path: string,
    existing: readonly InviteEventRecord[],
    added: readonly InviteEventRecord[],
  ): Promise<void>
  /** Replaces the content, including backups, because `records` may lack deleted personal data. */
  replace(path: string, records: readonly InviteEventRecord[]): Promise<void>
}

type OpenFile = {
  readonly release: () => Promise<void>
  index: RecordIndex
  /** `undefined` after a failed write, when the content is not known. */
  fingerprint: string | null | undefined
}

/** One data file: its lock, the records it holds, and noticing changes made by others. */
export const createRecordFile = (path: string, format: RecordFileFormat) => {
  let opened: OpenFile | null = null

  const open = async () => {
    if (opened) return opened
    await mkdir(dirname(path), { recursive: true })
    const release = await acquireLock(path)
    try {
      const records = await format.read(path, { repair: true })
      opened = {
        release,
        index: createRecordIndex(records),
        fingerprint: await readFingerprint(path),
      }
      return opened
    } catch (error) {
      await release()
      throw error
    }
  }

  const openCurrent = async () => {
    const file = await open()
    const fingerprint = await readFingerprint(path)
    if (fingerprint !== file.fingerprint) {
      file.index = createRecordIndex(
        await format.read(path, { repair: file.fingerprint === undefined }),
      )
      file.fingerprint = await readFingerprint(path)
    }
    return file
  }

  /** A failed write may have left part of the data, so the file must be read again. */
  const write = async (file: OpenFile, task: () => Promise<void>) => {
    file.fingerprint = undefined
    await task()
    file.fingerprint = await readFingerprint(path)
  }

  /**
   * Somebody may be in the middle of editing the file. The last valid state is still correct
   * for reading, and the next write reports the problem.
   */
  const openForReading = async () => {
    const file = await open()
    return openCurrent().catch(() => file)
  }

  return {
    open: async () => {
      await open()
    },

    load: async (guildId: string, cursor: string | null): Promise<StoreSlice> =>
      (await openForReading()).index.load(guildId, cursor),

    append: async (records: readonly InviteEventRecord[]) => {
      const file = await openCurrent()
      const added = file.index.withoutKnown(records)
      if (added.length === 0) return
      await write(file, () => format.add(path, file.index.all, added))
      file.index.add(added)
    },

    rewrite: async (guildId: string, transform: RewriteRecords) => {
      const file = await openCurrent()
      const records = rewriteGuildRecords(file.index.all, guildId, transform)
      await write(file, () => format.replace(path, records))
      file.index = createRecordIndex(records)
    },

    guildIds: async () => (await openForReading()).index.guildIds(),

    close: async () => {
      const file = opened
      opened = null
      await file?.release()
    },
  }
}

export type RecordFile = ReturnType<typeof createRecordFile>

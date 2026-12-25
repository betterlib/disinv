import { rename } from 'node:fs/promises'
import type { InviteEventRecord } from '../../records'
import { backUpFile, backupPathOf, readTextFile, replaceFile } from './file'
import type { RecordFileFormat } from './record-file'

/** A file that is always written as a whole. */
export type SnapshotCodec = {
  parse(text: string): readonly InviteEventRecord[]
  /** `current` is the content of the file, `null` when there is none. */
  serialize(records: readonly InviteEventRecord[], current: string | null): string
}

const tryParse = (codec: SnapshotCodec, text: string) => {
  try {
    return { records: codec.parse(text) }
  } catch (error) {
    return { error }
  }
}

/** Snapshot files keep the previous version as a backup and fall back to it when damaged. */
export const createSnapshotFormat = (codec: SnapshotCodec, fsync: boolean): RecordFileFormat => {
  const recover = async (path: string, problem: unknown) => {
    const backup = await readTextFile(backupPathOf(path))
    const parsed = backup === null ? null : tryParse(codec, backup)
    if (backup === null || !parsed?.records) return null

    const damagedPath = `${path}.damaged-${Date.now()}`
    if (problem !== null) await rename(path, damagedPath)
    await replaceFile(path, backup, fsync)
    process.emitWarning(
      problem === null
        ? `${path} was missing and has been restored from its backup.`
        : `${path} was damaged and has been restored from its backup. The damaged file is ${damagedPath}.`,
      'DisinvWarning',
    )
    return parsed.records
  }

  return {
    read: async (path, { repair }) => {
      const text = await readTextFile(path)
      if (text === null) return (repair && (await recover(path, null))) || []
      const parsed = tryParse(codec, text)
      if (parsed.records) return parsed.records
      const recovered = repair && (await recover(path, parsed.error))
      if (!recovered) throw parsed.error
      return recovered
    },

    add: async (path, existing, added) => {
      const text = codec.serialize([...existing, ...added], await readTextFile(path))
      await backUpFile(path)
      await replaceFile(path, text, fsync)
    },

    replace: async (path, records) => {
      await replaceFile(path, codec.serialize(records, await readTextFile(path)), fsync)
      await backUpFile(path)
    },
  }
}

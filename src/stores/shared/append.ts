import { InvalidRecordError } from '../../errors'
import type { InviteEventRecord } from '../../records'
import { appendText, cutFileAfter, readLastCharacter, readTextFile, replaceFile } from './file'
import type { RecordFileFormat } from './record-file'

/** A file that grows line by line. */
export type AppendCodec = {
  /** First line of a new file, with its line break. */
  readonly header: string
  /** One or more lines, each with its line break. */
  serialize(records: readonly InviteEventRecord[]): string
  /**
   * Parses a whole file. `unfinished` is the text of a last line that was cut off by a crash,
   * empty when the file is complete.
   */
  parse(text: string): {
    readonly records: readonly InviteEventRecord[]
    readonly unfinished: string
  }
}

export const createAppendFormat = (codec: AppendCodec, fsync: boolean): RecordFileFormat => ({
  read: async (path, { repair }) => {
    const text = await readTextFile(path)
    if (text === null || text === '') return []
    const { records, unfinished } = codec.parse(text)
    if (unfinished !== '') {
      if (!repair) throw new InvalidRecordError(`The last line of ${path} is not valid.`)
      await cutFileAfter(path, text.slice(0, text.length - unfinished.length))
      process.emitWarning(
        `${path} ended with an unfinished line, which has been removed: ${unfinished}`,
        'DisinvWarning',
      )
    }
    return records
  },

  add: async (path, _existing, added) => {
    const lastCharacter = await readLastCharacter(path)
    // A file edited by hand often lacks the last line break.
    const separator = lastCharacter === '\n' ? '' : '\n'
    const start = lastCharacter === '' ? codec.header : separator
    await appendText(path, start + codec.serialize(added), fsync)
  },

  replace: (path, records) => replaceFile(path, codec.header + codec.serialize(records), fsync),
})

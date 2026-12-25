import { readdir, readFile, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { DisinvError, InvalidRecordError } from './errors'
import type { InviteEventRecord } from './records'
import type { InviteStore } from './store'
import { createCsvCodec, csvStore } from './stores/csv'
import { jsonCodec, jsonStore } from './stores/json'
import { createJsoncCodec, jsoncStore } from './stores/jsonc'
import { jsonlCodec, jsonlStore } from './stores/jsonl'
import type { AppendCodec } from './stores/shared/append'
import { hasErrorCode } from './stores/shared/error-code'
import type { FileStoreOptions } from './stores/shared/file-store'
import { readDatabase } from './stores/shared/sqlite-database'
import { sqliteStore } from './stores/sqlite'

export const DATA_FORMATS = ['json', 'jsonc', 'jsonl', 'csv', 'tsv', 'sqlite'] as const
export type DataFormat = (typeof DATA_FORMATS)[number]

export const isDataFormat = (name: string): name is DataFormat =>
  (DATA_FORMATS as readonly string[]).includes(name)

/** `null` when the extension is not known. */
export const guessFormat = (path: string): DataFormat | null => {
  const extension = extname(path).slice(1).toLowerCase()
  if (extension === 'db' || extension === 'sqlite3') return 'sqlite'
  return isDataFormat(extension) ? extension : null
}

/** What is at a path, `null` for nothing. */
export const readPathKind = async (path: string) => {
  try {
    return (await stat(path)).isDirectory() ? 'directory' : 'file'
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return null
    throw error
  }
}

const parseLines = (codec: AppendCodec, text: string) => {
  if (text.trim() === '') throw new InvalidRecordError('the file is empty')
  const { records, unfinished } = codec.parse(text)
  if (unfinished === '') return records
  throw new InvalidRecordError(`the last line is not finished: ${unfinished.slice(0, 80)}`)
}

const parseText = (format: Exclude<DataFormat, 'sqlite'>, text: string) => {
  switch (format) {
    case 'json':
      return jsonCodec.parse(text)
    case 'jsonc':
      return createJsoncCodec(false).parse(text)
    case 'jsonl':
      return parseLines(jsonlCodec, text)
    case 'csv':
      return parseLines(createCsvCodec(','), text)
    case 'tsv':
      return parseLines(createCsvCodec('\t'), text)
  }
}

const readOne = async (path: string, format: DataFormat): Promise<readonly InviteEventRecord[]> => {
  try {
    if (format === 'sqlite') return readDatabase(path)
    return parseText(format, (await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    throw new DisinvError(`${path}: ${reason}`, { cause })
  }
}

/**
 * Reads a data file, or a directory with one file per guild. Stores are not used for this,
 * because they lock the file and repair a damaged one.
 */
export const readDataFile = async (
  path: string,
  format: DataFormat,
): Promise<readonly InviteEventRecord[]> => {
  if ((await readPathKind(path)) !== 'directory') return readOne(path, format)
  const names = (await readdir(path)).filter((name) => /^\d{1,20}\./.test(name))
  const files = names.filter((name) => name.endsWith(`.${format}`)).sort()
  if (files.length === 0) throw new DisinvError(`${path}: no .${format} files of guilds`)

  const records: InviteEventRecord[] = []
  for (const name of files) {
    for (const record of await readOne(join(path, name), format)) records.push(record)
  }
  return records
}

const openStore = (format: DataFormat, path: string, perGuild: boolean): InviteStore => {
  const options: FileStoreOptions = perGuild ? { directory: path } : { path }
  switch (format) {
    case 'json':
      return jsonStore(options)
    case 'jsonc':
      return jsoncStore(options)
    case 'jsonl':
      return jsonlStore(options)
    case 'csv':
    case 'tsv':
      return csvStore({ ...options, dialect: format })
    case 'sqlite':
      if (perGuild) throw new DisinvError('SQLite keeps all guilds in one file, not a directory.')
      return sqliteStore({ path })
  }
}

/** Writes a new data file, or a directory with one file per guild. */
export const writeDataFile = async (
  path: string,
  format: DataFormat,
  records: readonly InviteEventRecord[],
  { perGuild }: { readonly perGuild: boolean },
) => {
  const store = openStore(format, path, perGuild)
  try {
    await store.append(records)
  } finally {
    await store.close()
  }
}

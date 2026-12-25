import { readdir, readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import {
  DATA_FORMATS,
  type DataFormat,
  guessFormat,
  isDataFormat,
  readDataFile,
  readPathKind,
  writeDataFile,
} from './data-file'
import { DisinvError } from './errors'
import type { InviteEventRecord } from './records'

const USAGE = `Usage:
  disinv convert --in <path> --out <path> [--from <format>] [--to <format>] [--guild <id>]
  disinv inspect --in <path> [--from <format>] [--guild <id>]
  disinv validate --in <path> [--from <format>]

Commands:
  convert    write the data to a new file in another format
  inspect    show what a file contains
  validate   check a file, and exit with 1 when something is wrong

Options:
  -i, --in <path>      data file, or a directory with one file per guild
  -o, --out <path>     new file, or a directory for one file per guild when it ends with a slash
      --from <format>  format of the input, by default taken from the file extension
      --to <format>    format of the output, by default taken from the file extension
      --guild <id>     use only the events of this guild
  -h, --help           show this help
  -V, --version        show the version

Formats: ${DATA_FORMATS.join(', ')}
The input is never changed, and existing files are never overwritten.
`

/** The command line itself is wrong, as opposed to the data. */
class UsageError extends DisinvError {}

type Output = { write(text: string): unknown }

const OPTIONS = {
  in: { type: 'string', short: 'i' },
  out: { type: 'string', short: 'o' },
  from: { type: 'string' },
  to: { type: 'string' },
  guild: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'V' },
} as const

const parseCommandLine = (args: readonly string[]) => {
  try {
    return parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true })
  } catch (cause) {
    throw new UsageError(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

type Values = ReturnType<typeof parseCommandLine>['values']

const chooseFormat = (path: string, name: string | undefined, option: string): DataFormat => {
  if (name !== undefined) {
    if (isDataFormat(name)) return name
    throw new UsageError(`Unknown format ${name}. Use one of ${DATA_FORMATS.join(', ')}.`)
  }
  const guessed = guessFormat(path)
  if (guessed) return guessed
  throw new UsageError(`The format of ${path} is not clear from its name. Add --${option}.`)
}

const readInput = async ({ in: path, from, guild }: Values) => {
  if (path === undefined) throw new UsageError('--in is missing.')
  if ((await readPathKind(path)) === null) throw new DisinvError(`${path} does not exist.`)
  const format = chooseFormat(path, from, 'from')
  const all = await readDataFile(path, format)
  const records = guild === undefined ? all : all.filter(({ guildId }) => guildId === guild)
  if (guild !== undefined && records.length === 0) {
    throw new DisinvError(`${path} has no events of guild ${guild}.`)
  }
  return { path, format, records }
}

const countBy = (records: readonly InviteEventRecord[], key: 'guildId' | 'type') => {
  const counts = new Map<string, number>()
  for (const record of records) counts.set(record[key], (counts.get(record[key]) ?? 0) + 1)
  return [...counts].sort(([, a], [, b]) => b - a)
}

const summarize = (records: readonly InviteEventRecord[]) =>
  `events: ${records.length}, guilds: ${countBy(records, 'guildId').length}`

const convert = async (values: Values) => {
  const { out } = values
  if (out === undefined) throw new UsageError('--out is missing.')
  const kind = await readPathKind(out)
  const perGuild = kind === 'directory' || /[\\/]$/.test(out)
  const to = chooseFormat(out, values.to, 'to')
  if (kind === 'file') throw new DisinvError(`${out} already exists. Choose another path.`)
  if (kind === 'directory' && (await readdir(out)).length > 0) {
    throw new DisinvError(`${out} is not empty. Choose another path.`)
  }

  const { path, records: all } = await readInput(values)
  if (all.length === 0) throw new DisinvError(`${path} has no events to convert.`)
  const seen = new Set<string>()
  const records = all.filter(({ id }) => !seen.has(id) && seen.add(id))
  await writeDataFile(out, to, records, { perGuild })
  return `Wrote ${out} (${summarize(records)})\n`
}

const inspect = async (values: Values) => {
  const { path, format, records } = await readInput(values)
  const times = records.map(({ createdAt }) => createdAt)
  const formatTime = (time: number) => new Date(time).toISOString()
  const first = times.reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY)
  const last = times.reduce((a, b) => Math.max(a, b), Number.NEGATIVE_INFINITY)
  const formatCounts = (title: string, counts: readonly (readonly [string, number])[]) =>
    counts.length === 0 ? [] : [title, ...counts.map(([name, count]) => `  ${name}: ${count}`)]

  const lines = [
    `file: ${path}`,
    `format: ${format}`,
    summarize(records),
    ...(records.length === 0 ? [] : [`period: ${formatTime(first)} to ${formatTime(last)}`]),
    ...formatCounts('events by type:', countBy(records, 'type')),
    ...formatCounts('events by guild:', countBy(records, 'guildId')),
  ]
  return `${lines.join('\n')}\n`
}

const validate = async (values: Values) => {
  const { path, records } = await readInput(values)
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const { id } of records) {
    if (seen.has(id)) repeated.add(id)
    seen.add(id)
  }
  if (repeated.size > 0) {
    throw new DisinvError(
      `${path}: only the first event of each ID counts, but these IDs appear more than once: ${[...repeated].join(', ')}`,
    )
  }
  return `${path} is valid (${summarize(records)})\n`
}

const COMMANDS = { convert, inspect, validate }

const isCommand = (name: string): name is keyof typeof COMMANDS => Object.hasOwn(COMMANDS, name)

const readVersion = async (packagePath: URL) => {
  const { version } = JSON.parse(await readFile(packagePath, 'utf8')) as { version: string }
  return `${version}\n`
}

/** Runs the command line and returns the exit code: 1 for a problem with the data, 2 for usage. */
export const runCli = async (
  args: readonly string[],
  {
    stdout,
    stderr,
    packagePath,
  }: { readonly stdout: Output; readonly stderr: Output; readonly packagePath: URL },
) => {
  try {
    const { values, positionals } = parseCommandLine(args)
    if (values.help) {
      stdout.write(USAGE)
      return 0
    }
    if (values.version) {
      stdout.write(await readVersion(packagePath))
      return 0
    }
    const [command, ...rest] = positionals
    if (command === undefined) throw new UsageError('A command is missing.')
    if (!isCommand(command)) throw new UsageError(`Unknown command ${command}.`)
    if (rest.length > 0) throw new UsageError(`Unexpected argument ${rest[0]}.`)
    stdout.write(await COMMANDS[command](values))
    return 0
  } catch (error) {
    stderr.write(`disinv: ${error instanceof Error ? error.message : String(error)}\n`)
    if (!(error instanceof UsageError)) return 1
    stderr.write('Try "disinv --help" for more information.\n')
    return 2
  }
}

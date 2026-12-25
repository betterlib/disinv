import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DATA_FORMATS, type DataFormat, readDataFile, writeDataFile } from './data-file'
import type { InviteEventRecord } from './records'
import { runCli } from './run-cli'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'disinv-cli-'))
})
afterEach(() => rm(directory, { recursive: true, force: true }))

const pathOf = (name: string) => join(directory, name)

const run = async (...args: string[]) => {
  const output = { out: '', err: '' }
  const exitCode = await runCli(args, {
    stdout: { write: (text) => (output.out += text) },
    stderr: { write: (text) => (output.err += text) },
    packagePath: new URL('../package.json', import.meta.url),
  })
  return { exitCode, ...output }
}

const RECORDS: InviteEventRecord[] = [
  { id: 'a', guildId: '1', createdAt: 0, type: 'bonus', userId: '9007199254740993', amount: 1 },
  { id: 'b', guildId: '2', createdAt: 1000, type: 'label', inviteCode: 'x', label: 'é, "y"\nz' },
  { id: 'c', guildId: '1', createdAt: 2000, type: 'reset', userId: null },
]
const extensionOf = (format: DataFormat) => (format === 'sqlite' ? 'db' : format)
const prepare = async (format: DataFormat = 'json') => {
  const path = pathOf(`in.${extensionOf(format)}`)
  await writeDataFile(path, format, RECORDS, { perGuild: false })
  return path
}

describe('convert', () => {
  const pairs = DATA_FORMATS.map(
    (from, index) => [from, DATA_FORMATS[(index + 1) % DATA_FORMATS.length] as DataFormat] as const,
  )

  it.each(pairs)(
    'turns %s into %s without loss and without touching the input',
    async (from, to) => {
      const input = await prepare(from)
      const [before, files] = [await readFile(input), await readdir(directory)]
      const output = pathOf(`out.${extensionOf(to)}`)
      expect(await run('convert', '--in', input, '--out', output)).toMatchObject({
        exitCode: 0,
        err: '',
        out: expect.stringContaining('events: 3, guilds: 2'),
      })
      expect(await readDataFile(output, to)).toEqual(RECORDS)
      expect(await readFile(input)).toEqual(before)
      expect((await readdir(directory)).sort()).toEqual([...files, `out.${extensionOf(to)}`].sort())
    },
  )

  it('splits into one file per guild and joins them again', async () => {
    const input = await prepare()
    const split = pathOf('guilds')
    expect((await run('convert', '-i', input, '-o', `${split}/`, '--to', 'jsonl')).exitCode).toBe(0)
    expect((await readdir(split)).sort()).toEqual(['1.jsonl', '2.jsonl'])
    const joined = pathOf('joined.csv')
    expect((await run('convert', '-i', split, '--from', 'jsonl', '-o', joined)).exitCode).toBe(0)
    expect((await readDataFile(joined, 'csv')).map(({ id }) => id)).toEqual(['a', 'c', 'b'])
  })

  it('selects a guild', async () => {
    const output = pathOf('out.json')
    const input = await prepare()
    await run('convert', '--in', input, '--out', output, '--guild', '2')
    expect(await readDataFile(output, 'json')).toEqual([RECORDS[1]])
    const missing = await run('convert', '--in', input, '--out', pathOf('x.json'), '--guild', '3')
    expect(missing).toMatchObject({
      exitCode: 1,
      err: expect.stringContaining('no events of guild 3'),
    })
  })

  it('never overwrites, and creates nothing for bad input', async () => {
    const input = await prepare()
    const existing = pathOf('existing.csv')
    await run('convert', '--in', input, '--out', existing, '--guild', '2')
    const before = await readFile(existing, 'utf8')
    expect(await run('convert', '--in', input, '--out', existing)).toMatchObject({ exitCode: 1 })
    expect(await readFile(existing, 'utf8')).toBe(before)
    await mkdir(pathOf('full'))
    await writeFile(pathOf('full/x'), '')
    expect(
      await run('convert', '--in', input, '--out', pathOf('full'), '--to', 'json'),
    ).toMatchObject({ exitCode: 1, err: expect.stringContaining('not empty') })

    await writeFile(pathOf('broken.json'), '{ "version": 1, "events": [')
    await writeFile(pathOf('none.json'), '{ "version": 1, "events": [] }')
    for (const name of ['broken.json', 'none.json', 'missing.json']) {
      const result = await run('convert', '--in', pathOf(name), '--out', pathOf('out.csv'))
      expect(result).toMatchObject({ exitCode: 1, out: '' })
      expect(result.err).toContain(name)
    }
    expect(await readdir(directory)).not.toContain('out.csv')
  })
})

it('inspect shows the contents', async () => {
  const { exitCode, out } = await run('inspect', '--in', await prepare())
  expect(exitCode).toBe(0)
  expect(out.split('\n').slice(1)).toEqual([
    'format: json',
    'events: 3, guilds: 2',
    'period: 1970-01-01T00:00:00.000Z to 1970-01-01T00:00:02.000Z',
    'events by type:',
    '  bonus: 1',
    '  label: 1',
    '  reset: 1',
    'events by guild:',
    '  1: 2',
    '  2: 1',
    '',
  ])
})

describe('validate', () => {
  it.each(DATA_FORMATS)('accepts %s', async (format) => {
    expect(await run('validate', '--in', await prepare(format))).toMatchObject({ exitCode: 0 })
  })

  it.each([
    ['cut.jsonl', '{"version":1}\n{"id":"a","gui', 'not finished'],
    ['empty.csv', '', 'empty'],
    ['typo.jsonc', '{ "version": 1, "events": [{ "id": "a", "type": "bonsu" }] }', 'bonsu'],
    ['other.db', 'not a database', 'other.db'],
  ])('refuses %s and leaves it alone', async (name, content, reason) => {
    await writeFile(pathOf(name), content)
    const result = await run('validate', '--in', pathOf(name))
    expect(result).toMatchObject({ exitCode: 1, err: expect.stringContaining(reason) })
    expect(await readFile(pathOf(name), 'utf8')).toBe(content)
    expect(await readdir(directory)).toEqual([name])
  })

  it('finds IDs that appear twice', async () => {
    const [event] = RECORDS
    await writeFile(pathOf('x.json'), JSON.stringify({ version: 1, events: [event, event] }))
    expect(await run('validate', '--in', pathOf('x.json'))).toMatchObject({
      exitCode: 1,
      err: expect.stringContaining('more than once: a'),
    })
  })
})

describe('usage', () => {
  it.each([
    [[], 'A command is missing'],
    [['delete'], 'Unknown command delete'],
    [['inspect'], '--in is missing'],
    [['inspect', '--in', 'package.json', '--nope'], '--nope'],
    [['inspect', 'package.json', '--in', 'package.json'], 'Unexpected argument'],
    [['inspect', '--in', 'LICENSE-MIT'], 'Add --from'],
    [['inspect', '--in', 'package.json', '--from', 'xml'], 'Unknown format xml'],
  ])('%j exits with 2', async (args, message) => {
    const result = await run(...args)
    expect(result).toMatchObject({ exitCode: 2, out: '' })
    expect(result.err).toContain(message)
  })

  it('shows help and the version', async () => {
    expect(await run('--help')).toMatchObject({
      exitCode: 0,
      out: expect.stringContaining('Usage:'),
    })
    expect(await run('--version')).toMatchObject({
      exitCode: 0,
      out: expect.stringMatching(/^\d+\.\d+\.\d+/),
    })
  })
})

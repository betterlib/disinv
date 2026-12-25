import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InviteEventRecord } from '../records'
import type { InviteStore } from '../store'
import { createStoreTests } from '../store-tests'
import { createCsvCodec, csvStore } from './csv'
import { jsonStore } from './json'
import { jsoncStore } from './jsonc'
import { jsonlCodec, jsonlStore } from './jsonl'
import { memoryStore } from './memory'
import { createAppendFormat } from './shared/append'
import type { FileStoreOptions } from './shared/file-store'
import { createRecordFile } from './shared/record-file'
import { type SqliteDatabase, sqliteStore } from './sqlite'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'disinv-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})

const FILE_STORES = {
  json: jsonStore,
  jsonc: jsoncStore,
  jsonl: jsonlStore,
  csv: csvStore,
  tsv: (options: FileStoreOptions) => csvStore({ ...options, dialect: 'tsv' }),
} as const
type FileStoreName = keyof typeof FILE_STORES
const FILE_STORE_NAMES = Object.keys(FILE_STORES) as FileStoreName[]

const STORES: Record<string, () => InviteStore> = {
  memory: memoryStore,
  sqlite: () => sqliteStore({ path: join(directory, 'nested', 'data.db') }),
  ...Object.fromEntries(
    FILE_STORE_NAMES.flatMap((name) => [
      [name, () => FILE_STORES[name]({ path: join(directory, 'nested', `data.${name}`) })],
      [`${name}, one file per guild`, () => FILE_STORES[name]({ directory })],
      [`${name} with fsync`, () => FILE_STORES[name]({ path: join(directory, name), fsync: true })],
    ]),
  ),
}

describe.each(Object.entries(STORES))('%s', (_, open) => {
  for (const { name, run } of createStoreTests(() => ({ open }))) it(name, run)

  it('keeps the order of appends that were not awaited', async () => {
    const store = open()
    const ids = Array.from({ length: 20 }, (_, index) => `r${index}`)
    await Promise.all(ids.map((id) => store.append([bonus(id)])))
    expect(await idsIn(store)).toEqual(ids)
    await store.close()
  })
})

const bonus = (id: string, guildId = '1'): InviteEventRecord => ({
  id,
  guildId,
  createdAt: 1,
  type: 'bonus',
  userId: '10',
  amount: 1,
})
const idsIn = async (store: InviteStore, guildId = '1') =>
  (await store.load(guildId, null)).records.map(({ id }) => id)

describe.each(FILE_STORE_NAMES)('%s files', (name) => {
  const pathOf = () => join(directory, `data.${name}`)
  const open = () => FILE_STORES[name]({ path: pathOf() })
  const write = async (...ids: string[]) => {
    const store = open()
    await store.append(ids.map((id) => bonus(id)))
    await store.close()
  }

  it('leaves no lock or temporary file behind', async () => {
    await write('a')
    expect((await readdir(directory)).filter((file) => /lock|tmp/.test(file))).toEqual([])
  })

  it('refuses a second store until the first one is closed', async () => {
    const [first, second] = [open(), open()]
    await first.open()
    await expect(second.open()).rejects.toMatchObject({ name: 'StoreLockedError' })
    await first.close()
    await second.append([bonus('a')])
    expect(await idsIn(second)).toEqual(['a'])
    await second.close()
  })

  it('reads and keeps what somebody else changed', async () => {
    const store = open()
    await store.append([bonus('a'), bonus('b')])
    const before = await store.load('1', null)
    const text = await readFile(pathOf(), 'utf8')
    await writeFile(pathOf(), text.replace('"b"', '"edited"').replace(/^b(?=[,\t])/m, 'edited'))
    expect(await store.load('1', before.cursor)).toMatchObject({ complete: true })
    await store.append([bonus('c')])
    expect(await idsIn(store)).toEqual(['a', 'edited', 'c'])
    await store.close()
    expect(await readFile(pathOf(), 'utf8')).toContain('edited')
  })

  it('neither overwrites nor repairs a file that is broken while it is edited', async () => {
    const store = open()
    await store.append([bonus('a')])
    await store.append([bonus('b')])
    const intact = await readFile(pathOf(), 'utf8')
    const broken = `${intact}{ "unfinished": "edit`
    await writeFile(pathOf(), broken)
    expect(await idsIn(store)).toEqual(['a', 'b'])
    await expect(store.append([bonus('c')])).rejects.toMatchObject({ name: /Error/ })
    expect(await readFile(pathOf(), 'utf8')).toBe(broken)

    await writeFile(pathOf(), intact)
    await store.append([bonus('c')])
    expect(await idsIn(store)).toEqual(['a', 'b', 'c'])
    await store.close()
  })

  it('names the place of an invalid record and leaves the file alone', async () => {
    await write('a')
    const text = (await readFile(pathOf(), 'utf8')).replace(/(?<=[",\t])bonus/, 'bonsu')
    await writeFile(pathOf(), text)
    const store = open()
    await expect(store.open()).rejects.toMatchObject({
      name: 'InvalidRecordError',
      message: expect.stringMatching(/(events\[0\]|line 2).*bonsu/),
    })
    expect(await readFile(pathOf(), 'utf8')).toBe(text)
  })

  it('accepts a byte order mark and Windows line breaks', async () => {
    await write('a', 'b')
    const text = await readFile(pathOf(), 'utf8')
    await writeFile(pathOf(), `\uFEFF${text.replaceAll('\n', '\r\n')}`)
    const store = open()
    await store.append([bonus('c')])
    await store.close()
    const reopened = open()
    expect(await idsIn(reopened)).toEqual(['a', 'b', 'c'])
    await reopened.close()
  })

  it('removes deleted records from every file', async () => {
    const store = open()
    await store.append([bonus('secret')])
    await store.append([bonus('b')])
    await store.rewrite('1', (records) => records.filter(({ id }) => id !== 'secret'))
    await store.close()
    const contents = await Promise.all(
      (await readdir(directory)).map((file) => readFile(join(directory, file), 'utf8')),
    )
    expect(contents.join()).not.toContain('secret')
  })

  it('does not let a guild ID leave the directory', async () => {
    const store = FILE_STORES[name]({ directory: join(directory, 'guilds') })
    for (const guildId of ['../1', '..', '1/2', 'C:1', '']) {
      await expect(store.load(guildId, null)).rejects.toThrow(RangeError)
      await expect(store.append([bonus('a', guildId)])).rejects.toThrow(RangeError)
    }
    await store.close()
  })

  it('lets two stores use different guilds of one directory', async () => {
    const [first, second] = [FILE_STORES[name]({ directory }), FILE_STORES[name]({ directory })]
    await first.append([bonus('a', '1')])
    await second.append([bonus('b', '2')])
    await expect(second.append([bonus('c', '1')])).rejects.toMatchObject({
      name: 'StoreLockedError',
    })
    expect((await first.guildIds()).toSorted()).toEqual(['1', '2'])
    await first.close()
    await second.close()
  })
})

describe('stale locks', () => {
  const path = () => join(directory, 'data.json')
  const lock = (owner: object) => writeFile(`${path()}.lock`, JSON.stringify(owner))
  const canOpen = async () => {
    const store = jsonStore({ path: path() })
    try {
      await store.open()
      return true
    } catch {
      return false
    } finally {
      await store.close()
    }
  }
  const now = () => Date.now()
  const host = hostname()

  it('takes over when the owner is gone', async () => {
    // Process IDs are multiples of four on Windows and limited to 2^22 on Linux.
    await lock({ token: 'x', pid: 2 ** 30 + 1, host, createdAt: now() })
    expect(await canOpen()).toBe(true)
  })

  it('takes over a lock that is older than this process, even with the same process ID', async () => {
    await lock({ token: 'x', pid: process.pid, host, createdAt: 0 })
    expect(await canOpen()).toBe(true)
  })

  it('respects another thread of this process', async () => {
    await lock({ token: 'x', pid: process.pid, host, createdAt: now() })
    expect(await canOpen()).toBe(false)
  })

  it('waits for the heartbeat of another host to stop', async () => {
    await lock({ token: 'x', pid: 1, host: `not-${host}`, createdAt: 0 })
    expect(await canOpen()).toBe(false)
    const old = new Date(now() - 31_000)
    await utimes(`${path()}.lock`, old, old)
    expect(await canOpen()).toBe(true)
  })
})

describe.each(['json', 'jsonc'] as const)('recovery of %s', (name) => {
  const path = () => join(directory, `data.${name}`)
  const prepare = async () => {
    const store = FILE_STORES[name]({ path: path() })
    await store.append([bonus('a')])
    await store.append([bonus('b')])
    await store.close()
  }

  it('restores the backup of a damaged file and keeps the damaged one', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    await prepare()
    await writeFile(path(), '{ "version": 1, "ev')
    const store = FILE_STORES[name]({ path: path() })
    expect(await idsIn(store)).toEqual(['a'])
    await store.close()
    const damaged = (await readdir(directory)).find((file) => file.includes('damaged'))
    expect(await readFile(join(directory, damaged ?? ''), 'utf8')).toBe('{ "version": 1, "ev')
    expect(warn).toHaveBeenCalledOnce()
  })

  it('refuses to start empty when the backup is damaged as well', async () => {
    await prepare()
    await writeFile(path(), 'damaged')
    await writeFile(`${path()}.bak`, 'damaged too')
    const store = FILE_STORES[name]({ path: path() })
    await expect(store.append([bonus('c')])).rejects.toThrow()
    expect(await readFile(path(), 'utf8')).toBe('damaged')
  })

  it('refuses data of a newer version', async () => {
    await writeFile(path(), '{ "version": 2, "events": [] }')
    const store = FILE_STORES[name]({ path: path() })
    await expect(store.open()).rejects.toMatchObject({ name: 'UnsupportedVersionError' })
  })
})

describe.each(['jsonl', 'csv', 'tsv'] as const)('unfinished lines of %s', (name) => {
  const codec = { jsonl: jsonlCodec, csv: createCsvCodec(','), tsv: createCsvCodec('\t') }[name]
  const last = { ...bonus('last'), metadata: { text: 'é"\n🎉' } }

  it('are recognized wherever a crash cut them off', () => {
    const complete = codec.header + codec.serialize([bonus('a')])
    const full = Buffer.from(complete + codec.serialize([last]))
    for (let length = Buffer.byteLength(complete) + 1; length < full.length; length++) {
      const text = full.subarray(0, length).toString()
      const { records, unfinished } = codec.parse(text)
      const ids = records.map(({ id }) => id)
      if (unfinished === '') expect(ids).toEqual(['a', 'last'])
      else expect([ids, text]).toEqual([['a'], complete + unfinished])
    }
  })

  it('are removed from the file before the next line is written', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const path = join(directory, `data.${name}`)
    const complete = `\uFEFF${codec.header}${codec.serialize([bonus('a')])}`
    const lastLine = Buffer.from(codec.serialize([last]))
    // Cuts the emoji in half.
    const cut = lastLine.subarray(0, lastLine.indexOf('🎉') + 2)
    await writeFile(path, Buffer.concat([Buffer.from(complete), cut]))
    const store = FILE_STORES[name]({ path })
    await store.append([bonus('next')])
    await store.close()
    expect(await readFile(path, 'utf8')).toBe(complete + codec.serialize([bonus('next')]))
    expect(warn).toHaveBeenCalledOnce()
  })

  it('stay when only the last line break is missing', async () => {
    const path = join(directory, `data.${name}`)
    await writeFile(path, (codec.header + codec.serialize([bonus('a')])).slice(0, -1))
    const store = FILE_STORES[name]({ path })
    await store.append([bonus('b')])
    await store.close()
    expect(codec.parse(await readFile(path, 'utf8')).records).toEqual([bonus('a'), bonus('b')])
  })

  it('are removed after a write that failed halfway', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const path = join(directory, `data.${name}`)
    const format = createAppendFormat(codec, false)
    const add = vi.fn(format.add).mockImplementationOnce(async () => {
      await writeFile(path, codec.header + codec.serialize([last]).slice(0, -5))
      throw new Error('disk full')
    })
    const file = createRecordFile(path, { ...format, add })
    await expect(file.append([last])).rejects.toThrow('disk full')
    await file.append([last])
    await file.close()
    expect(codec.parse(await readFile(path, 'utf8')).records).toEqual([last])
  })

  it('refuses a damaged line in the middle and names it', async () => {
    const path = join(directory, `data.${name}`)
    const store = FILE_STORES[name]({ path })
    await store.append([bonus('a'), bonus('b')])
    await store.close()
    const lines = (await readFile(path, 'utf8')).split('\n')
    await writeFile(path, [lines[0], lines[1]?.slice(0, 10), lines[2], ''].join('\n'))
    await expect(FILE_STORES[name]({ path }).open()).rejects.toMatchObject({
      name: 'InvalidRecordError',
      message: expect.stringContaining('line 2'),
    })
  })
})

describe('sqlite', () => {
  it('accepts a database that is already open', async () => {
    const sqlite = process.getBuiltinModule('node:sqlite' as never) as {
      DatabaseSync: new (path: string) => SqliteDatabase
    }
    const store = sqliteStore({ database: new sqlite.DatabaseSync(':memory:') })
    await store.append([bonus('a')])
    expect(await idsIn(store)).toEqual(['a'])
    await store.close()
  })

  it('asks for a newer Node.js when node:sqlite is missing', () => {
    vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined as never)
    expect(() => sqliteStore({ path: ':memory:' })).toThrow(/Node\.js 22\.13 or newer/)
  })

  it('removes deleted records from the database and its log', async () => {
    const store = sqliteStore({ path: join(directory, 'data.db') })
    // Enough records to leave whole pages unused after the deletion.
    const secrets = Array.from({ length: 200 }, (_, index) => ({
      ...bonus(`s${index}`),
      metadata: { text: 'very-secret-text' },
    }))
    await store.append([...secrets, bonus('b')])
    await store.rewrite('1', (records) => records.filter(({ id }) => id === 'b'))
    const contents = await Promise.all(
      (await readdir(directory)).map((file) => readFile(join(directory, file), 'latin1')),
    )
    await store.close()
    expect(contents.join()).not.toContain('very-secret-text')
  })
})

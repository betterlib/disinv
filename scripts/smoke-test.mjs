// Tries the installed package without any dev tooling. Run it in a directory where disinv is installed.
import { deepStrictEqual, rejects, throws } from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const { exports, version } = require('disinv/package.json')

for (const path of Object.keys(exports).filter((path) => path !== './package.json')) {
  const name = join('disinv', path).replaceAll('\\', '/')
  const [esm, cjs] = [await import(name), require(name)]
  const namesOf = (module) =>
    Object.keys(module)
      .filter((key) => key !== 'default' && key !== 'module.exports')
      .sort()
  deepStrictEqual(namesOf(esm), namesOf(cjs), `${name} differs between ESM and CJS`)
}

const { InviteTracker } = await import('disinv')
const { createFakeClient, createStoreTests } = await import('disinv/testing')
const { jsonStore } = await import('disinv/stores/json')
const { jsoncStore } = await import('disinv/stores/jsonc')
const { jsonlStore } = await import('disinv/stores/jsonl')
const { csvStore } = await import('disinv/stores/csv')
const { sqliteStore } = await import('disinv/stores/sqlite')

const [major, minor] = process.versions.node.split('.').map(Number)
const supportsSqlite = major > 22 || (major === 22 && minor >= 13)
const stores = [
  jsonStore,
  jsoncStore,
  jsonlStore,
  csvStore,
  ...(supportsSqlite ? [sqliteStore] : []),
]

for (const createStore of stores) {
  const tests = createStoreTests(async () => {
    const directory = await mkdtemp(join(tmpdir(), 'disinv-smoke-'))
    return {
      open: () => createStore({ path: join(directory, 'data') }),
      dispose: () => rm(directory, { recursive: true, force: true }),
    }
  })
  for (const { run } of tests) await run()
}
if (!supportsSqlite) throws(() => sqliteStore({ path: ':memory:' }), /Node\.js 22\.13 or newer/)

const { client, addGuild } = createFakeClient({ shape: 'v14' })
const guild = addGuild('1')
guild.createInvite({ code: 'a', inviterId: '10' })
const tracker = new InviteTracker(client, { joinWindowMs: 0 })
await Promise.all([once(tracker, 'clientReady'), tracker.start()])
guild.join('20', { code: 'a' })
const [, invite] = await once(tracker, 'guildMemberAdd')
deepStrictEqual(invite.inviterId, '10')
await tracker.destroy()
await rejects(tracker.syncAll(), { name: 'TrackerDestroyedError' })

const cli = join(require.resolve('disinv/package.json'), '..', 'dist', 'cli.mjs')
const output = execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf8' })
deepStrictEqual(output, `${version}\n`)
console.log(`disinv ${version} works on Node.js ${process.versions.node}`)

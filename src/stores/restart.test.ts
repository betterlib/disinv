import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { InviteStore } from '../store'
import { createFakeClient } from '../testing'
import { InviteTracker } from '../tracker'
import { csvStore } from './csv'
import { jsonStore } from './json'
import { jsoncStore } from './jsonc'
import { jsonlStore } from './jsonl'
import { sqliteStore } from './sqlite'

let directory: string
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'disinv-'))
})
afterEach(() => rm(directory, { recursive: true, force: true }))

const STORES: Record<string, (path: string) => InviteStore> = {
  json: (path) => jsonStore({ path }),
  jsonc: (path) => jsoncStore({ path }),
  jsonl: (path) => jsonlStore({ path }),
  csv: (path) => csvStore({ path }),
  sqlite: (path) => sqliteStore({ path }),
}

it.each(Object.entries(STORES))('%s keeps statistics over a restart', async (name, open) => {
  const startBot = async () => {
    const fake = createFakeClient({ shape: 'v14' })
    const guild = fake.addGuild('1')
    guild.createInvite({ code: 'a', inviterId: '10' })
    const storage = open(join(directory, `data.${name}`))
    const tracker = new InviteTracker(fake.client, { storage, joinWindowMs: 0 })
    const synced = vi.fn()
    tracker.on('clientReady', synced)
    await tracker.start()
    await vi.waitFor(() => expect(synced).toHaveBeenCalled())
    return { guild, tracker }
  }

  const before = await startBot()
  const joined = vi.fn()
  before.tracker.on('guildMemberAdd', joined)
  before.guild.join('20', { code: 'a' })
  await vi.waitFor(() => expect(joined).toHaveBeenCalled())
  await before.tracker.addBonus('1', '10', 5)
  const stats = await before.tracker.fetchStats('1', '10')
  await before.tracker.destroy()

  const after = await startBot()
  expect(stats).toMatchObject({ regular: 1, bonus: 5 })
  expect(await after.tracker.fetchStats('1', '10')).toEqual(stats)
  expect(await after.tracker.fetchInviter('1', '20')).toMatchObject({ invite: { inviterId: '10' } })
  await after.tracker.destroy()
})

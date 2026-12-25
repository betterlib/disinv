import { randomUUID } from 'node:crypto'
import { readFile, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { StoreLockedError } from '../../errors'
import { hasErrorCode } from './error-code'

const HEARTBEAT_MS = 10_000
const STALE_AFTER_MS = 30_000

type LockOwner = {
  readonly token: string
  readonly pid: number
  readonly host: string
  readonly createdAt: number
}

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means that the process exists but belongs to someone else.
    return hasErrorCode(error, 'EPERM')
  }
}

const readOwner = async (lockPath: string) => {
  try {
    return JSON.parse(await readFile(lockPath, 'utf8')) as LockOwner
  } catch (error) {
    // A process that is just creating the lock has not written its content yet.
    if (error instanceof SyntaxError || hasErrorCode(error, 'ENOENT')) return null
    throw error
  }
}

const isStale = async (lockPath: string) => {
  const owner = await readOwner(lockPath)
  if (owner?.host === hostname()) {
    // After a container restarts, the old lock can carry the process ID of the new process.
    if (owner.pid === process.pid) {
      return owner.createdAt < Date.now() - process.uptime() * 1000
    }
    return !isRunning(owner.pid)
  }
  try {
    const { mtimeMs } = await stat(lockPath)
    return Date.now() - mtimeMs > STALE_AFTER_MS
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return true
    throw error
  }
}

const ignoreMissing = (error: unknown) => {
  if (!hasErrorCode(error, 'ENOENT')) throw error
}

/** Takes the lock next to `path` and returns the function that releases it. */
export const acquireLock = async (path: string) => {
  const lockPath = `${path}.lock`
  const owner: LockOwner = {
    token: randomUUID(),
    pid: process.pid,
    host: hostname(),
    createdAt: Date.now(),
  }

  const create = () => writeFile(lockPath, JSON.stringify(owner), { flag: 'wx' })
  try {
    await create()
  } catch (error) {
    if (!hasErrorCode(error, 'EEXIST')) throw error
    if (!(await isStale(lockPath))) {
      throw new StoreLockedError(`${path} is in use. If that is wrong, delete ${lockPath}.`, {
        cause: error,
      })
    }
    await unlink(lockPath).catch(ignoreMissing)
    await create()
  }

  // Other hosts cannot check the process ID, so they rely on the time of the file.
  const heartbeat = setInterval(() => {
    const now = new Date()
    utimes(lockPath, now, now).catch(() => {})
  }, HEARTBEAT_MS)
  heartbeat.unref()

  return async () => {
    clearInterval(heartbeat)
    const current = await readOwner(lockPath)
    if (current?.token === owner.token) await unlink(lockPath).catch(ignoreMissing)
  }
}

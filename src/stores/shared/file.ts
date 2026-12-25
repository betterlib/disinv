import { copyFile, open, readFile, rename, stat, truncate } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { hasErrorCode } from './error-code'

const RENAME_RETRY_DELAYS_MS = [10, 50, 100, 200, 400]

const BYTE_ORDER_MARK = '\uFEFF'

/** Reads a text file without its byte order mark. Returns `null` when there is no file. */
export const readTextFile = async (path: string) => {
  try {
    const text = await readFile(path, 'utf8')
    return text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return null
    throw error
  }
}

/** Changes whenever somebody writes or replaces the file. `null` when there is no file. */
export const readFingerprint = async (path: string) => {
  try {
    const { mtimeNs, size, ino } = await stat(path, { bigint: true })
    return `${ino}:${size}:${mtimeNs}`
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return null
    throw error
  }
}

const writeText = async (path: string, flags: 'w' | 'a', text: string, fsync: boolean) => {
  const file = await open(path, flags)
  try {
    await file.writeFile(text)
    if (fsync) await file.sync()
  } finally {
    await file.close()
  }
}

/** The last byte of a file as text, empty when the file is empty or missing. */
export const readLastCharacter = async (path: string) => {
  try {
    const file = await open(path, 'r')
    try {
      const { size } = await file.stat()
      if (size === 0) return ''
      const { buffer } = await file.read(Buffer.alloc(1), 0, 1, size - 1)
      return buffer.toString('latin1')
    } finally {
      await file.close()
    }
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return ''
    throw error
  }
}

/** Shortens a file to `text`, which must be the beginning of what `readTextFile` returned. */
export const cutFileAfter = async (path: string, text: string) => {
  // Counted from the start: a character cut in half has another length once it is decoded.
  const content = await readFile(path, 'utf8')
  const mark = content.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : ''
  await truncate(path, Buffer.byteLength(mark + text))
}

export const appendText = (path: string, text: string, fsync: boolean) =>
  writeText(path, 'a', text, fsync)

const renameWithRetry = async (from: string, to: string) => {
  for (const delayMs of RENAME_RETRY_DELAYS_MS) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      // On Windows, virus scanners and editors briefly block replacing a file.
      if (!hasErrorCode(error, 'EPERM', 'EACCES', 'EBUSY')) throw error
      await delay(delayMs)
    }
  }
  await rename(from, to)
}

/** Replaces a file in one step, so that a crash leaves either the old or the new content. */
export const replaceFile = async (path: string, text: string, fsync: boolean) => {
  const temporaryPath = `${path}.tmp`
  await writeText(temporaryPath, 'w', text, fsync)
  await renameWithRetry(temporaryPath, path)
}

export const backupPathOf = (path: string) => `${path}.bak`

/** Copies the current file to its backup. Does nothing when there is no file yet. */
export const backUpFile = async (path: string) => {
  try {
    await copyFile(path, backupPathOf(path))
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) throw error
  }
}

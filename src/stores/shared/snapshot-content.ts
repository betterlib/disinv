import { InvalidRecordError, UnsupportedVersionError } from '../../errors'
import { parseRecord } from '../../parse-record'

export const FORMAT_VERSION = 1

export const assertVersion = (version: unknown) => {
  if (version === FORMAT_VERSION) return
  if (typeof version === 'number' && version > FORMAT_VERSION) {
    throw new UnsupportedVersionError(
      `The data has version ${version}, but this version of disinv supports up to ${FORMAT_VERSION}.`,
    )
  }
  throw new InvalidRecordError(`version must be ${FORMAT_VERSION}`)
}

/** Checks the content shared by the JSON and JSONC stores. */
export const parseSnapshotContent = (content: unknown) => {
  if (typeof content !== 'object' || content === null) {
    throw new InvalidRecordError('expected an object with version and events')
  }
  const { version, events } = content as Record<string, unknown>
  assertVersion(version)
  if (!Array.isArray(events)) throw new InvalidRecordError('events must be an array')
  return events.map((event, index) => parseRecord(event, `events[${index}]`))
}

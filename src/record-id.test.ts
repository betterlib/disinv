import { expect, it } from 'vitest'
import { createRecordIdGenerator } from './record-id'

it('encodes the time like the ULID specification', () => {
  expect(createRecordIdGenerator()(1469918176385)).toMatch(/^01ARYZ6S41[0-9A-HJKMNP-TV-Z]{16}$/)
})

it('stays unique and sorted within one millisecond and when the clock goes back', () => {
  const createId = createRecordIdGenerator()
  const ids = Array.from({ length: 1000 }, (_, index) => createId(index < 500 ? 2000 : 1000))
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids.toSorted()).toEqual(ids)
})

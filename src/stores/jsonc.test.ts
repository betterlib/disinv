import { describe, expect, it } from 'vitest'
import type { InviteEventRecord } from '../records'
import { createJsoncCodec } from './jsonc'

const codec = createJsoncCodec(true)

const bonus = (id: string, amount = 1): InviteEventRecord => ({
  id,
  guildId: '1',
  createdAt: 1,
  type: 'bonus',
  userId: '10',
  amount,
})
const line = (id: string, amount = 1) => JSON.stringify(bonus(id, amount))
const file = (events: string) => `// top
{
  /* version */ "version": 1, // stays
  // events
  "events": [${events}] // behind
}
// bottom
`

const COMMENTED = file(`
    // about a
    ${line('a')}, // behind a
    // about b
    /* more about b */
    ${line('b')}, // behind b
    // about c
    ${line('c')} // behind c
    // end
  `)

describe('comments', () => {
  it('stay when nothing changes', () => {
    expect(codec.serialize([bonus('a'), bonus('b'), bonus('c')], COMMENTED)).toBe(COMMENTED)
  })

  it('stay with their event when another one is appended', () => {
    const records = [bonus('a'), bonus('b'), bonus('c'), bonus('d')]
    expect(codec.serialize(records, COMMENTED)).toBe(
      COMMENTED.replace(`${line('c')} // behind c`, `${line('c')}, // behind c\n    ${line('d')}`),
    )
  })

  it.each([
    ['first', [bonus('b'), bonus('c')], `\n    // about a\n    ${line('a')}, // behind a`],
    [
      'middle',
      [bonus('a'), bonus('c')],
      `\n    // about b\n    /* more about b */\n    ${line('b')}, // behind b`,
    ],
  ])('of the removed %s event go away, and no others', (_, records, removed) => {
    expect(codec.serialize(records, COMMENTED)).toBe(COMMENTED.replace(removed, ''))
  })

  it('of the event before the removed last one stay', () => {
    expect(codec.serialize([bonus('a'), bonus('b')], COMMENTED)).toBe(
      COMMENTED.replace(`\n    // about c\n    ${line('c')} // behind c`, '').replace(
        `${line('b')},`,
        line('b'),
      ),
    )
  })

  it('move with their event', () => {
    const text = file(`${line('a')}, // x\n    /* y */ ${line('b')} // z\n  `)
    const next = codec.serialize([bonus('new'), bonus('b'), bonus('a')], text)
    expect(codec.parse(next)).toEqual([bonus('new'), bonus('b'), bonus('a')])
    expect(next).toContain(`/* y */ ${line('b')}, // z`)
    expect(next).toContain(`${line('a')} // x`)
  })

  it('inside of an event stay when a value of it changes', () => {
    const event = (amount: number) => `{
      "id": "a", // the ID
      "guildId": "1", "createdAt": 1, "type": "bonus", "userId": "10",
      "amount": ${amount} /* changed later */
    }`
    expect(codec.serialize([bonus('a', 7)], file(event(1)))).toBe(file(event(7)))
  })
})

describe('layouts written by hand', () => {
  it.each([
    ['events on one line', `${line('a')}, /* about b */ ${line('b')}`],
    ['a trailing comma', `\n    ${line('a')},\n    ${line('b')},\n  `],
    ['a comment before the comma', `\n    ${line('a')} /* x */ , // y\n    ${line('b')}\n  `],
    ['Windows line breaks', `\r\n    ${line('a')}, // x\r\n    ${line('b')}\r\n  `],
    ['a line comment at the end', `\n    ${line('a')},\n    ${line('b')} // x\n`],
  ])('survive every kind of change: %s', (_, events) => {
    const text = file(events)
    const comments = text.match(/\/\/ [xy]|\/\* x \*\//g) ?? []
    for (const records of [
      [bonus('a'), bonus('b'), bonus('c')],
      [bonus('a')],
      [bonus('b')],
      [bonus('b'), bonus('c')],
      [],
    ]) {
      const next = codec.serialize(records, text)
      expect(codec.parse(next)).toEqual(records)
      if (records.length === 3) for (const comment of comments) expect(next).toContain(comment)
    }
  })

  it('keeps a comment on the same line in front of the next event', () => {
    const text = file(`${line('a')}, /* about b */ ${line('b')}`)
    expect(codec.serialize([bonus('b')], text)).toBe(file(` /* about b */ ${line('b')}`))
    expect(codec.serialize([bonus('a')], text)).toBe(file(line('a')))
  })
})

describe('new files', () => {
  it('explain the format unless the template is turned off', () => {
    const [withTemplate, plain] = [true, false].map((template) =>
      createJsoncCodec(template).serialize([bonus('a')], null),
    )
    expect(withTemplate).toMatch(/^\/\/ /)
    expect(plain).toBe(`{\n  "version": 1,\n  "events": [\n    ${line('a')}\n  ]\n}\n`)
    expect(codec.parse(withTemplate ?? '')).toEqual([bonus('a')])
  })
})

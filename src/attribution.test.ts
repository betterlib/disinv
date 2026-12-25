import { describe, expect, it } from 'vitest'
import { attributeJoins, countUnexplainedJoins, type InviteObservation } from './attribution'
import type { InviteDelta } from './cache'

const delta = (code: string, uses: number, inviterId: string | null = '1'): InviteDelta => ({
  invite: { code, uses, inviterId, maxUses: 0, expiresTimestamp: null },
  uses,
})

const compared = (
  parts: Partial<Omit<Extract<InviteObservation, { status: 'compared' }>, 'status'>>,
): InviteObservation => ({
  status: 'compared',
  deltas: [],
  exhausted: [],
  vanity: 'none',
  ...parts,
})

const attribute = (joins: number, observation: InviteObservation) =>
  attributeJoins(joins, observation, (code) => (code === 'labelled' ? 'campaign' : null))

const summarize = ({ attribution, credits, usedCodes }: ReturnType<typeof attribute>) => ({
  type: attribution.type,
  inviterId: attribution.inviterId,
  code: attribution.code,
  candidates: attribution.candidates.map(({ code }) => code),
  credits: credits.map(({ scope, candidate, amount }) => [scope, candidate.code, amount]),
  usedCodes,
})

const nothing = { inviterId: null, code: null, candidates: [], credits: [], usedCodes: [] }

describe('certain joins', () => {
  it.each([1, 3])('attributes %i joins to the only invite that gained as many uses', (joins) => {
    expect(attribute(joins, compared({ deltas: [delta('labelled', joins)] }))).toEqual({
      attribution: {
        type: 'normal',
        inviterId: '1',
        code: 'labelled',
        label: 'campaign',
        candidates: [],
      },
      credits: [],
      usedCodes: [],
    })
  })

  it('attributes a join to an exhausted invite and marks it as used', () => {
    expect(summarize(attribute(1, compared({ exhausted: [delta('once', 1)] })))).toEqual({
      ...nothing,
      type: 'normal',
      inviterId: '1',
      code: 'once',
      usedCodes: ['once'],
    })
  })

  it('ignores deleted invites and the vanity URL when live invites explain every join', () => {
    const observation = compared({
      deltas: [delta('a', 1)],
      exhausted: [delta('once', 1)],
      vanity: { code: 'cool', uses: 1 },
    })
    expect(summarize(attribute(1, observation))).toMatchObject({ type: 'normal', code: 'a' })
  })

  it('attributes a join to the vanity URL without an inviter', () => {
    const observation = compared({ vanity: { code: 'cool', uses: 1 } })
    expect(summarize(attribute(1, observation))).toEqual({
      ...nothing,
      type: 'vanity',
      code: 'cool',
    })
  })

  it('treats uses before and after a deletion as one invite', () => {
    const observation = compared({ deltas: [delta('a', 1)], exhausted: [delta('a', 1)] })
    expect(summarize(attribute(2, observation))).toMatchObject({ type: 'normal', code: 'a' })
  })
})

describe('ambiguous joins', () => {
  it('credits both inviters but names neither when two invites gained one use each', () => {
    const observation = compared({ deltas: [delta('a', 1, '1'), delta('b', 1, '2')] })
    expect(summarize(attribute(2, observation))).toEqual({
      ...nothing,
      type: 'ambiguous',
      candidates: ['a', 'b'],
      credits: [
        ['inviter', 'a', 1],
        ['inviter', 'b', 1],
      ],
    })
  })

  it('names the inviter when all candidates share one', () => {
    const observation = compared({ deltas: [delta('a', 1, '1'), delta('b', 1, '1')] })
    expect(summarize(attribute(2, observation))).toMatchObject({
      type: 'ambiguous',
      inviterId: '1',
      code: null,
      credits: [
        ['code', 'a', 1],
        ['code', 'b', 1],
      ],
    })
  })

  it('credits nobody when invites gained more uses than there were joins', () => {
    const observation = compared({ deltas: [delta('a', 2)] })
    expect(summarize(attribute(1, observation))).toEqual({
      ...nothing,
      type: 'ambiguous',
      candidates: ['a'],
    })
  })

  it('credits only observed uses when some joins stay unexplained', () => {
    const observation = compared({ deltas: [delta('a', 1)] })
    expect(summarize(attribute(2, observation))).toEqual({
      ...nothing,
      type: 'ambiguous',
      candidates: ['a'],
      credits: [['inviter', 'a', 1]],
    })
  })

  it.each([
    ['two deleted invites', compared({ exhausted: [delta('x', 1, '1'), delta('y', 1, '2')] })],
    [
      'a deleted invite and the vanity URL',
      compared({ exhausted: [delta('x', 1)], vanity: { code: 'cool', uses: 1 } }),
    ],
    [
      'a deleted invite while vanity uses are not known',
      compared({ exhausted: [delta('x', 1)], vanity: 'unverified' }),
    ],
  ])('credits nobody when one join fits %s', (_, observation) => {
    expect(summarize(attribute(1, observation))).toMatchObject({
      type: 'ambiguous',
      inviterId: null,
      credits: [],
      usedCodes: [],
    })
  })
})

describe('joins without evidence', () => {
  it.each([
    ['permissions', { status: 'permissions' }],
    ['unknown', { status: 'unknown' }],
    ['unknown', compared({})],
    ['unknown', compared({ vanity: { code: 'cool', uses: 0 } })],
  ] as const)('returns %s', (type, observation) => {
    expect(summarize(attribute(1, observation))).toEqual({ ...nothing, type })
  })
})

it('counts the joins that live invites do not explain', () => {
  expect(countUnexplainedJoins(3, [delta('a', 1), delta('b', 1)])).toBe(1)
  expect(countUnexplainedJoins(1, [delta('a', 2)])).toBe(0)
})

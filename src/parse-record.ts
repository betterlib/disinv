import { InvalidRecordError } from './errors'
import type { InviteEventRecord } from './records'

type FieldKind =
  'string' | 'nullable string' | 'integer' | 'boolean' | 'candidates' | readonly string[]

type BaseField = 'id' | 'guildId' | 'createdAt' | 'metadata' | 'type'
type RecordType = InviteEventRecord['type']
type FieldsOf<Type extends RecordType> = Record<
  Exclude<keyof Extract<InviteEventRecord, { type: Type }>, BaseField>,
  FieldKind
>

const CLASSIFICATIONS = ['regular', 'fake']

/** Fields of every record type, apart from the ones that all records share. */
export const RECORD_FIELDS: { readonly [Type in RecordType]: FieldsOf<Type> } = {
  join: {
    userId: 'string',
    bot: 'boolean',
    attribution: ['normal', 'vanity', 'bot', 'ambiguous', 'permissions', 'unknown'],
    inviterId: 'nullable string',
    inviteCode: 'nullable string',
    label: 'nullable string',
    classification: CLASSIFICATIONS,
    candidates: 'candidates',
    batchId: 'nullable string',
  },
  credit: {
    batchId: 'string',
    scope: ['inviter', 'code'],
    inviterId: 'nullable string',
    inviteCode: 'string',
    label: 'nullable string',
    amount: 'integer',
  },
  leave: { userId: 'string', joinId: 'nullable string' },
  reclassify: { userId: 'string', joinId: 'string', classification: CLASSIFICATIONS },
  bonus: { userId: 'string', amount: 'integer' },
  reset: { userId: 'nullable string' },
  label: { inviteCode: 'string', label: 'nullable string' },
  milestone: { userId: 'string', amount: 'integer' },
}

const isRecordType = (value: unknown): value is RecordType =>
  typeof value === 'string' && Object.hasOwn(RECORD_FIELDS, value)

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNullableString = (value: unknown) => value === null || typeof value === 'string'

const isCandidate = (value: unknown) =>
  isObject(value) &&
  Object.keys(value).length === 4 &&
  (value.source === 'invite' || value.source === 'vanity') &&
  typeof value.code === 'string' &&
  isNullableString(value.inviterId) &&
  isNullableString(value.label)

const matchesKind = (value: unknown, kind: FieldKind) => {
  switch (kind) {
    case 'string':
      return typeof value === 'string'
    case 'nullable string':
      return isNullableString(value)
    case 'integer':
      return Number.isSafeInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'candidates':
      return Array.isArray(value) && value.every(isCandidate)
    default:
      return typeof value === 'string' && kind.includes(value)
  }
}

const describeKind = (kind: FieldKind) =>
  typeof kind === 'string' ? `a ${kind}` : `one of ${kind.join(', ')}`

/**
 * Checks a record that was read from outside. Unknown fields are refused,
 * because in a file edited by hand they are most likely typing mistakes.
 */
export const parseRecord = (value: unknown, place: string) => {
  const fail = (problem: string) => new InvalidRecordError(`${place}: ${problem}`)
  if (!isObject(value)) throw fail('expected an object')
  const { type } = value
  if (!isRecordType(type)) throw fail(`unknown type ${JSON.stringify(type)}`)

  const fields: Readonly<Record<string, FieldKind>> = {
    id: 'string',
    guildId: 'string',
    createdAt: 'integer',
    ...RECORD_FIELDS[type],
  }
  for (const [name, kind] of Object.entries(fields)) {
    if (!matchesKind(value[name], kind)) throw fail(`${name} must be ${describeKind(kind)}`)
  }
  if (value.metadata !== undefined && !isObject(value.metadata)) {
    throw fail('metadata must be an object')
  }
  const unknownField = Object.keys(value).find(
    (name) => !Object.hasOwn(fields, name) && name !== 'type' && name !== 'metadata',
  )
  if (unknownField !== undefined) throw fail(`unknown field ${unknownField}`)
  return value as InviteEventRecord
}

import { expect, it } from 'vitest'
import { accountCreatedAt, isAccountYoungerThan } from './account-age'

// Example snowflake from the Discord API reference.
const USER_ID = '175928847299117063'
const CREATED_AT = 1462015105796

it('reads the creation time from the user ID', () => {
  expect(accountCreatedAt(USER_ID)).toBe(CREATED_AT)
})

it('stops treating an account as young at exactly the minimum age', () => {
  expect(isAccountYoungerThan(USER_ID, 1000, CREATED_AT + 999)).toBe(true)
  expect(isAccountYoungerThan(USER_ID, 1000, CREATED_AT + 1000)).toBe(false)
})

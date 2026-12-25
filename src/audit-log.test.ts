import { expect, it } from 'vitest'
import { findBotInviter } from './audit-log'

const entry = (targetId: string, executorId: string, createdTimestamp: number) => ({
  targetId,
  executorId,
  createdTimestamp,
})
const query = { botId: 'bot', joinedAt: 10_000, toleranceMs: 1000 }

it('needs both the bot and the time to match', () => {
  const entries = [entry('other', 'wrong-bot', 10_000), entry('bot', 'earlier-visit', 8999)]
  expect(findBotInviter(entries, query)).toBeNull()
  expect(findBotInviter([...entries, entry('bot', 'adder', 9000)], query)).toBe('adder')
})

it('prefers the entry closest to the join', () => {
  const entries = [entry('bot', 'far', 9100), entry('bot', 'near', 9900)]
  expect(findBotInviter(entries, query)).toBe('near')
})

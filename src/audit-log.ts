export type BotAddEntry = {
  readonly targetId: string | null
  readonly executorId: string | null
  readonly createdTimestamp: number
}

/**
 * Finds who added a bot. Both the bot and the time must match,
 * because the log also holds earlier additions of the same bot.
 */
export const findBotInviter = (
  entries: Iterable<BotAddEntry>,
  { botId, joinedAt, toleranceMs }: { botId: string; joinedAt: number; toleranceMs: number },
) => {
  const [closest] = [...entries]
    .map((entry) => ({ entry, distance: Math.abs(entry.createdTimestamp - joinedAt) }))
    .filter(({ entry, distance }) => entry.targetId === botId && distance <= toleranceMs)
    .sort((a, b) => a.distance - b.distance)
  return closest?.entry.executorId ?? null
}

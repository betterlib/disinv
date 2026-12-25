const DISCORD_EPOCH_MS = 1_420_070_400_000n
const SNOWFLAKE_TIMESTAMP_SHIFT = 22n

export const accountCreatedAt = (userId: string) =>
  Number((BigInt(userId) >> SNOWFLAKE_TIMESTAMP_SHIFT) + DISCORD_EPOCH_MS)

export const isAccountYoungerThan = (userId: string, minimumAgeMs: number, now: number) =>
  now - accountCreatedAt(userId) < minimumAgeMs

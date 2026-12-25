export const hasErrorCode = (error: unknown, ...codes: readonly string[]) =>
  error instanceof Error &&
  'code' in error &&
  typeof error.code === 'string' &&
  codes.includes(error.code)

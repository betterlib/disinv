const CROCKFORD_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const TIME_LENGTH = 10
const RANDOM_LENGTH = 16

const encodeTime = (now: number) =>
  Array.from({ length: TIME_LENGTH }, (_, index) =>
    CROCKFORD_BASE32.charAt(Math.floor(now / 32 ** (TIME_LENGTH - 1 - index)) % 32),
  ).join('')

const randomDigits = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(RANDOM_LENGTH)), (byte) => byte % 32)

const increment = (digits: readonly number[]) => {
  const carryIndex = digits.findLastIndex((digit) => digit < 31)
  return digits.map((digit, index) => {
    if (index < carryIndex) return digit
    return index === carryIndex ? digit + 1 : 0
  })
}

/**
 * Creates a ULID generator. IDs from one generator sort in creation order,
 * even within one millisecond or after the clock moves backwards.
 */
export const createRecordIdGenerator = () => {
  let lastTime = -1
  let lastDigits: readonly number[] = []

  return (now: number) => {
    if (now > lastTime) {
      lastTime = now
      lastDigits = randomDigits()
    } else {
      lastDigits = increment(lastDigits)
    }
    return encodeTime(lastTime) + lastDigits.map((digit) => CROCKFORD_BASE32.charAt(digit)).join('')
  }
}

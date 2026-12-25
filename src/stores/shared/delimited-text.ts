import { InvalidRecordError } from '../../errors'

export type Delimiter = ',' | '\t'

/** `null` is written as nothing and an empty string as `""`, so that both survive. */
export type Cell = string | null

export const formatRow = (cells: readonly Cell[], delimiter: Delimiter) => {
  const formatted = cells.map((cell) => {
    if (cell === null) return ''
    const needsQuotes = cell === '' || cell.includes(delimiter) || /["\r\n]/.test(cell)
    return needsQuotes ? `"${cell.replaceAll('"', '""')}"` : cell
  })
  return `${formatted.join(delimiter)}\n`
}

export type Row = { readonly cells: readonly Cell[]; readonly line: number; readonly start: number }

/**
 * Splits delimited text into rows as described in RFC 4180, with LF or CRLF line breaks.
 * `openQuoteAt` is the start of the last row when its quotes are never closed.
 */
export const parseRows = (text: string, delimiter: Delimiter) => {
  const rows: Row[] = []
  let position = 0
  let line = 1

  const readQuoted = () => {
    let value = ''
    position += 1
    while (true) {
      const quote = text.indexOf('"', position)
      if (quote === -1) return null
      value += text.slice(position, quote)
      position = quote + 1
      if (text[position] !== '"') break
      value += '"'
      position += 1
    }
    line += value.split('\n').length - 1
    return value
  }

  const readPlain = () => {
    const start = position
    while (position < text.length && text[position] !== delimiter && text[position] !== '\n') {
      if (text[position] === '"') {
        throw new InvalidRecordError(`line ${line}: a quote inside of an unquoted value`)
      }
      position += 1
    }
    const isAtLineBreak = text[position] === '\n'
    const value = text.slice(start, position)
    return isAtLineBreak && value.endsWith('\r') ? value.slice(0, -1) : value
  }

  while (position < text.length) {
    const row = { start: position, line }
    const cells: Cell[] = []
    while (true) {
      if (text[position] === '"') {
        const value = readQuoted()
        if (value === null) return { rows, openQuoteAt: row.start }
        cells.push(value)
        if (text.startsWith('\r\n', position)) position += 1
      } else {
        cells.push(readPlain() || null)
      }
      if (text[position] !== delimiter) break
      position += 1
    }
    if (position < text.length && text[position] !== '\n') {
      throw new InvalidRecordError(`line ${line}: unexpected text after a quoted value`)
    }
    position += 1
    line += 1
    rows.push({ ...row, cells })
  }
  return { rows, openQuoteAt: null }
}

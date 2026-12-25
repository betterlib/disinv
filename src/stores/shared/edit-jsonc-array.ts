import { createScanner, type Node, type SyntaxKind } from 'jsonc-parser'

// SyntaxKind is an ambient const enum, whose values cannot be used with verbatimModuleSyntax.
const COMMA = 5 satisfies SyntaxKind.CommaToken
const CLOSE_BRACKET = 4 satisfies SyntaxKind.CloseBracketToken
const LINE_COMMENT = 12 satisfies SyntaxKind.LineCommentTrivia
const BLOCK_COMMENT = 13 satisfies SyntaxKind.BlockCommentTrivia
const LINE_BREAK = 14 satisfies SyntaxKind.LineBreakTrivia
const WHITESPACE = 15 satisfies SyntaxKind.Trivia
const END_OF_FILE = 17 satisfies SyntaxKind.EOF

type Piece = {
  /** Line breaks and comments before the element. */
  readonly before: string
  /** Comments behind the element on the same line. */
  readonly after: string
}

/**
 * Finds where the text that belongs to an element ends: behind the comments on its line,
 * or right behind the comma when the next element is on the same line.
 */
const readAfter = (text: string, node: Node) => {
  const scanner = createScanner(text, false)
  scanner.setPosition(node.offset + node.length)
  let after = ''
  let commaEnd: number | null = null
  let afterAtComma = ''

  while (true) {
    switch (scanner.scan()) {
      case COMMA:
        commaEnd = scanner.getTokenOffset() + 1
        afterAtComma = after
        break
      case WHITESPACE:
      case LINE_COMMENT:
      case BLOCK_COMMENT:
        after += text.slice(
          scanner.getTokenOffset(),
          scanner.getTokenOffset() + scanner.getTokenLength(),
        )
        break
      case LINE_BREAK:
      case CLOSE_BRACKET:
      case END_OF_FILE:
        return { after: after.trimEnd(), end: scanner.getTokenOffset() }
      default:
        return { after: afterAtComma, end: commaEnd ?? scanner.getTokenOffset() }
    }
  }
}

/** An element of the new array. `source` is its index in the old one, `null` for a new element. */
export type ArrayItem = { readonly source: number | null; readonly value: string }

// Also matches inside of a block comment, where one more line break does no harm.
const hasLineComment = (text: string) => text.includes('//')
const startsWithLineBreak = (text: string) => /^\s*?\n/.test(text)

/**
 * Rebuilds the elements of an array. Comments above an element and on its line move and
 * disappear together with it, and all others stay.
 *
 * `modify` of jsonc-parser is not used for this: removing an element with it also removes the
 * comment above the next one, and appending moves the comment behind the last element.
 */
export const editJsoncArray = (text: string, array: Node, items: readonly ArrayItem[]) => {
  const contentStart = array.offset + 1
  const contentEnd = array.offset + array.length - 1
  const eol = text.includes('\r\n') ? '\r\n' : '\n'

  const pieces: Piece[] = []
  let position = contentStart
  for (const node of array.children ?? []) {
    const { after, end } = readAfter(text, node)
    pieces.push({ before: text.slice(position, node.offset), after })
    position = end
  }
  const rest = text.slice(position, contentEnd)

  let content = ''
  let previousAfter = ''
  for (const [index, { source, value }] of items.entries()) {
    const { before, after } = (source === null ? undefined : pieces[source]) ?? {
      before: `${eol}    `,
      after: '',
    }
    // A moved element must not end up inside of the line comment in front of it.
    const separator = hasLineComment(previousAfter) && !startsWithLineBreak(before) ? eol : ''
    const comma = index < items.length - 1 ? ',' : ''
    content += `${separator}${before}${value}${comma}${after}`
    previousAfter = after
  }
  const endsWithNewElement = items.at(-1)?.source === null
  const needsLineBreak =
    (endsWithNewElement || hasLineComment(previousAfter)) && !startsWithLineBreak(rest)
  return {
    offset: contentStart,
    length: contentEnd - contentStart,
    content: `${content}${needsLineBreak ? `${eol}  ` : ''}${rest}`,
  }
}

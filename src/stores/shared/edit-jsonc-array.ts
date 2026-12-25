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
  readonly node: Node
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

/**
 * Rebuilds the elements of an array without touching the comments of those that stay.
 *
 * `modify` of jsonc-parser is not used for this: removing an element with it also removes the
 * comment above the next one, and appending moves the comment behind the last element.
 *
 * `replacements` has one entry per element: its new text, or `null` to remove it together with
 * the comments above it and on its line.
 */
export const editJsoncArray = (
  text: string,
  array: Node,
  replacements: readonly (string | null)[],
  added: readonly string[],
) => {
  const elements = array.children ?? []
  const contentStart = array.offset + 1
  const contentEnd = array.offset + array.length - 1
  const eol = text.includes('\r\n') ? '\r\n' : '\n'

  const pieces: Piece[] = []
  let position = contentStart
  for (const node of elements) {
    const { after, end } = readAfter(text, node)
    pieces.push({ before: text.slice(position, node.offset), node, after })
    position = end
  }
  const rest = text.slice(position, contentEnd)

  const kept = pieces.flatMap(({ before, after }, index) => {
    const value = replacements[index]
    return value === null || value === undefined ? [] : [{ before, value, after }]
  })
  const all = [...kept, ...added.map((value) => ({ before: `${eol}    `, value, after: '' }))]
  const content = all
    .map(({ before, value, after }, index) => {
      const comma = index < all.length - 1 ? ',' : ''
      return `${before}${value}${comma}${after}`
    })
    .join('')
  const needsLineBreak = added.length > 0 && !/^\s*?\n/.test(rest)
  return {
    offset: contentStart,
    length: contentEnd - contentStart,
    content: `${content}${needsLineBreak ? `${eol}  ` : ''}${rest}`,
  }
}

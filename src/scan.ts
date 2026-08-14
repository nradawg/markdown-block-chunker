/**
 * The block scanner.
 *
 * This is the only place in the module that holds fence state, and the loop is written
 * so that fence state is consulted before any other question is asked. That ordering is
 * the whole point of the file. Every other structure in Markdown is recognised by a
 * pattern at the start of a line, and every one of those patterns occurs constantly
 * inside code: a comment starts with a hash, a shell pipeline and an ASCII table both
 * contain pipes, a Python docstring contains three quotes, a diff hunk starts with a
 * plus. If any of those questions is asked before "am I inside a fence", the scanner
 * reports headings and tables that do not exist, and it reports them as valid blocks,
 * so nothing downstream has any way to notice.
 */

import { ChunkerError } from './errors.js';
import {
  closesFence,
  isBlank,
  isBlockquoteStart,
  isThematicBreak,
  measureIndent,
  parseAtxHeading,
  parseFenceOpen,
  parseListItemStart,
  setextUnderlineLevel,
  splitLines,
  type FenceMarker,
} from './lines.js';
import { isTableStart, scanTable, type TableShape } from './tables.js';

export type BlockKind =
  | 'heading'
  | 'paragraph'
  | 'fence'
  | 'indentedCode'
  | 'table'
  | 'list'
  | 'blockquote'
  | 'thematicBreak';

export interface FenceInfo {
  readonly char: '`' | '~';
  readonly length: number;
  readonly info: string;
  /** False when the document ended before a matching closing run was found. */
  readonly closed: boolean;
}

export interface Block {
  readonly kind: BlockKind;
  /** The exact source lines of the block, joined with a single newline. */
  readonly text: string;
  /** 1-based line number of the first line of the block. */
  readonly startLine: number;
  /** 1-based line number of the last line of the block, inclusive. */
  readonly endLine: number;
  readonly headingLevel?: number;
  readonly headingText?: string;
  readonly fence?: FenceInfo;
  readonly table?: TableShape;
}

export type UnclosedFencePolicy = 'throw' | 'close';

export interface ScanOptions {
  /**
   * What to do when a fence is opened and the document ends before a matching closing
   * run appears. The default is 'throw'.
   */
  readonly onUnclosedFence?: UnclosedFencePolicy;
}

interface ScanState {
  readonly lines: readonly string[];
  readonly onUnclosedFence: UnclosedFencePolicy;
}

export function scanBlocks(input: string, options: ScanOptions = {}): Block[] {
  if (typeof input !== 'string') {
    throw new ChunkerError(
      'scanBlocks was given a value that is not a string. It reads Markdown source text, so read the file as UTF-8 text and pass the decoded string rather than a Buffer or a parsed object.',
      'badInput',
    );
  }
  const policy = options.onUnclosedFence ?? 'throw';
  const state: ScanState = { lines: splitLines(input), onUnclosedFence: policy };
  const blocks: Block[] = [];
  let index = 0;
  while (index < state.lines.length) {
    const line = state.lines[index] as string;
    if (isBlank(line)) {
      index += 1;
      continue;
    }

    // The dispatch order below is the precedence order, and it is load bearing.
    // Fences come first so that nothing inside a code block is ever examined as
    // markup. Thematic breaks come before list items because a line of "- - -"
    // satisfies both. Tables come before paragraphs because a table may interrupt
    // a paragraph, and paragraphs come last because a paragraph is the fallback.
    const fence = parseFenceOpen(line);
    if (fence !== null) {
      index = readFence(state, blocks, index, fence);
      continue;
    }
    if (measureIndent(line).width >= 4) {
      index = readIndentedCode(state, blocks, index);
      continue;
    }
    const heading = parseAtxHeading(line);
    if (heading !== null) {
      blocks.push({
        kind: 'heading',
        text: line,
        startLine: index + 1,
        endLine: index + 1,
        headingLevel: heading.level,
        headingText: heading.text,
      });
      index += 1;
      continue;
    }
    if (isThematicBreak(line)) {
      blocks.push({ kind: 'thematicBreak', text: line, startLine: index + 1, endLine: index + 1 });
      index += 1;
      continue;
    }
    if (isBlockquoteStart(line)) {
      index = readBlockquote(state, blocks, index);
      continue;
    }
    if (parseListItemStart(line) !== null) {
      index = readList(state, blocks, index);
      continue;
    }
    if (isTableStart(state.lines, index)) {
      index = readTable(state, blocks, index);
      continue;
    }
    index = readParagraph(state, blocks, index);
  }
  return blocks;
}

function readFence(state: ScanState, blocks: Block[], start: number, open: FenceMarker): number {
  const body: string[] = [state.lines[start] as string];
  let index = start + 1;
  let closed = false;
  while (index < state.lines.length) {
    const line = state.lines[index] as string;
    body.push(line);
    index += 1;
    if (closesFence(line, open)) {
      closed = true;
      break;
    }
  }
  if (!closed && state.onUnclosedFence === 'throw') {
    throw new ChunkerError(
      `The fenced code block opened on line ${start + 1} with ${open.length} ${open.char === '`' ? 'backtick' : 'tilde'} characters is never closed, and the document ends inside it. That leaves the rest of the document ambiguous: it is either code that lost its closing fence or prose that gained an accidental opening one, and the two readings produce completely different chunks. Fix the source by adding the closing fence, or pass onUnclosedFence: 'close' to treat the end of the document as the close, which is what CommonMark specifies.`,
      'unclosedFence',
      start + 1,
    );
  }
  blocks.push({
    kind: 'fence',
    text: body.join('\n'),
    startLine: start + 1,
    endLine: start + body.length,
    fence: { char: open.char, length: open.length, info: open.info, closed },
  });
  return index;
}

function readIndentedCode(state: ScanState, blocks: Block[], start: number): number {
  const body: string[] = [];
  let lastContent = -1;
  let index = start;
  while (index < state.lines.length) {
    const line = state.lines[index] as string;
    if (isBlank(line)) {
      body.push(line);
      index += 1;
      continue;
    }
    if (measureIndent(line).width < 4) break;
    body.push(line);
    lastContent = body.length - 1;
    index += 1;
  }
  // Blank lines that trail an indented code block belong to the document, not to the
  // block. Keeping them would attach whitespace to the chunk and, worse, would let a
  // run of blank lines before an unrelated paragraph count against the size budget.
  const kept = body.slice(0, lastContent + 1);
  blocks.push({
    kind: 'indentedCode',
    text: kept.join('\n'),
    startLine: start + 1,
    endLine: start + kept.length,
  });
  return start + kept.length;
}

function readBlockquote(state: ScanState, blocks: Block[], start: number): number {
  const body: string[] = [];
  let index = start;
  while (index < state.lines.length) {
    const line = state.lines[index] as string;
    if (isBlank(line)) break;
    if (isBlockquoteStart(line)) {
      body.push(line);
      index += 1;
      continue;
    }
    // A line with no marker continues the quoted paragraph lazily, but only if it is
    // plain text. Anything that starts a block of its own ends the quote instead.
    if (
      parseFenceOpen(line) !== null ||
      parseAtxHeading(line) !== null ||
      isThematicBreak(line) ||
      parseListItemStart(line) !== null
    ) {
      break;
    }
    body.push(line);
    index += 1;
  }
  blocks.push({
    kind: 'blockquote',
    text: body.join('\n'),
    startLine: start + 1,
    endLine: start + body.length,
  });
  return index;
}

/**
 * Reads a list, tracking fence state inside it.
 *
 * The fence tracking is not decoration. A fenced code block indented under a list item
 * routinely contains lines at the left margin, and a hash at the left margin inside that
 * code would otherwise end the list and be reported as a heading, which both breaks the
 * list in half and invents a section that the document does not have.
 */
function readList(state: ScanState, blocks: Block[], start: number): number {
  const body: string[] = [];
  let open: FenceMarker | null = null;
  let index = start;
  while (index < state.lines.length) {
    const line = state.lines[index] as string;
    if (open !== null) {
      body.push(line);
      if (closesFence(line, open)) open = null;
      index += 1;
      continue;
    }
    if (isBlank(line)) {
      let ahead = index;
      while (ahead < state.lines.length && isBlank(state.lines[ahead] as string)) ahead += 1;
      const next = state.lines[ahead];
      // A blank line ends the list unless what follows is indented content belonging to
      // an item, or another item at the top level. Loose lists are common enough that
      // stopping at the first blank line would shatter most real documents.
      if (next === undefined) break;
      if (measureIndent(next).width < 2 && parseListItemStart(next) === null) break;
      for (let k = index; k < ahead; k += 1) body.push(state.lines[k] as string);
      index = ahead;
      continue;
    }
    const fence = parseFenceOpen(line);
    if (fence !== null) {
      // A fence indented under an item belongs to the list. A fence at the left margin
      // is a sibling block, and swallowing it would make the list absorb the rest of
      // the document whenever a code sample follows a bullet without a blank line.
      if (fence.indentWidth >= 2) {
        open = fence;
        body.push(line);
        index += 1;
        continue;
      }
      break;
    }
    if (parseAtxHeading(line) !== null) break;
    if (isThematicBreak(line)) break;
    body.push(line);
    index += 1;
  }
  while (body.length > 0 && isBlank(body[body.length - 1] as string)) body.pop();
  blocks.push({
    kind: 'list',
    text: body.join('\n'),
    startLine: start + 1,
    endLine: start + body.length,
  });
  return start + body.length;
}

function readTable(state: ScanState, blocks: Block[], start: number): number {
  const { shape, next } = scanTable(state.lines, start);
  blocks.push({
    kind: 'table',
    text: [shape.headerLine, shape.delimiterLine, ...shape.rowLines].join('\n'),
    startLine: start + 1,
    endLine: next,
    table: shape,
  });
  return next;
}

function readParagraph(state: ScanState, blocks: Block[], start: number): number {
  const buffer: string[] = [];
  let index = start;
  while (index < state.lines.length) {
    const line = state.lines[index] as string;
    if (isBlank(line)) break;
    if (buffer.length > 0) {
      const level = setextUnderlineLevel(line);
      if (level !== null) {
        buffer.push(line);
        blocks.push({
          kind: 'heading',
          text: buffer.join('\n'),
          startLine: start + 1,
          endLine: start + buffer.length,
          headingLevel: level,
          headingText: buffer
            .slice(0, -1)
            .map((l) => l.trim())
            .join(' '),
        });
        return index + 1;
      }
      // A table may interrupt a paragraph, so the paragraph ends here and the outer
      // loop picks the table up. The check runs before the general interruption test
      // because a header row is otherwise indistinguishable from ordinary prose.
      if (isTableStart(state.lines, index)) break;
      if (interruptsParagraph(line)) break;
    }
    buffer.push(line);
    index += 1;
  }
  blocks.push({
    kind: 'paragraph',
    text: buffer.join('\n'),
    startLine: start + 1,
    endLine: start + buffer.length,
  });
  return index;
}

function interruptsParagraph(line: string): boolean {
  if (parseFenceOpen(line) !== null) return true;
  if (parseAtxHeading(line) !== null) return true;
  if (isThematicBreak(line)) return true;
  if (isBlockquoteStart(line)) return true;
  const item = parseListItemStart(line);
  if (item === null) return false;
  // An empty list item cannot interrupt a paragraph, and neither can an ordered item
  // that does not start at one. Both rules exist so that a sentence ending in a number
  // followed by a period does not silently become a list.
  if (item.empty) return false;
  if (item.ordered && item.number !== 1) return false;
  return true;
}

/** An indented code block never starts inside a paragraph, so this is exported for tests only. */
export function indentedCodeStarts(line: string): boolean {
  return !isBlank(line) && measureIndent(line).width >= 4;
}

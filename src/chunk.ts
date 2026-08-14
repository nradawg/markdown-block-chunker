/**
 * Packing blocks into chunks.
 *
 * Two blocks are treated as indivisible: a fenced or indented code block, and a
 * blockquote. Cutting a code block in half produces two fragments that each parse as
 * something, usually as prose, and nothing downstream can tell that they were code.
 *
 * A table is the interesting case. It is divisible, but only along one axis and only
 * with a repair applied at every cut, because the header row is the sole record of what
 * the columns mean. A split that keeps rows one to twenty in one chunk and twenty one to
 * forty in the next leaves the second chunk as an unlabelled grid, and a grid of numbers
 * is worse than useless to a retrieval system: it is confidently wrong, since the values
 * are real and the reader has no way to know which column they came from. So every part
 * after the first repeats the header and the delimiter row verbatim.
 */

import { ChunkerError, describeValue } from './errors.js';
import { closesFence, parseFenceOpen, parseListItemStart, type FenceMarker } from './lines.js';
import { renderTable } from './tables.js';
import type { Block, BlockKind } from './scan.js';

export interface HeadingRef {
  readonly level: number;
  readonly text: string;
}

export interface TablePart {
  /** 1-based position of this part within the table it came from. */
  readonly index: number;
  readonly total: number;
  /** True for every part after the first, where the header is a repeat rather than the original. */
  readonly headerRepeated: boolean;
}

export interface Chunk {
  readonly text: string;
  readonly size: number;
  /** 1-based line number of the first source line represented by this chunk. */
  readonly startLine: number;
  readonly endLine: number;
  readonly blockKinds: readonly BlockKind[];
  readonly blockIndexes: readonly number[];
  /** Enclosing headings in effect where the chunk begins, outermost first. */
  readonly headingPath: readonly HeadingRef[];
  /** True when the chunk exceeds maxSize because it holds one indivisible block. */
  readonly oversized: boolean;
  readonly tablePart?: TablePart;
}

export type OversizedPolicy = 'throw' | 'emit';

export interface PackSettings {
  readonly maxSize: number;
  readonly measure: (text: string) => number;
  readonly separator: string;
  readonly repeatHeadings: boolean;
  readonly onOversizedBlock: OversizedPolicy;
}

interface Piece {
  readonly text: string;
  readonly kind: BlockKind;
  readonly blockIndex: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly tablePart?: TablePart;
}

interface Segment {
  readonly start: number;
  readonly end: number;
}

const INDIVISIBLE: ReadonlySet<BlockKind> = new Set<BlockKind>([
  'fence',
  'indentedCode',
  'blockquote',
  'heading',
  'thematicBreak',
]);

function measureChecked(settings: PackSettings, text: string): number {
  const size = settings.measure(text);
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
    throw new ChunkerError(
      `The measure function returned ${describeValue(size)} for a candidate of ${text.length} characters, and a size has to be a finite number of zero or more. This matters more than a normal type error: a NaN makes every comparison against the budget false, so no candidate would ever look too large, and the chunker would hand back one chunk containing the whole document while reporting that it fits. Make the measure function return a finite count for every input, including the empty string, and make sure it is not forwarding a failure value from a tokenizer.`,
      'badMeasurement',
    );
  }
  return size;
}

function renderHeadingPrefix(path: readonly HeadingRef[]): string {
  return path
    .map((heading) => `${'#'.repeat(Math.min(Math.max(heading.level, 1), 6))} ${heading.text}`)
    .join('\n');
}

function assemble(path: readonly HeadingRef[], texts: readonly string[], settings: PackSettings): string {
  if (settings.repeatHeadings && path.length > 0) {
    return [renderHeadingPrefix(path), ...texts].join(settings.separator);
  }
  return texts.join(settings.separator);
}

function pushHeading(path: readonly HeadingRef[], heading: HeadingRef): HeadingRef[] {
  // A heading closes every open section at its level or deeper. Appending instead would
  // let an h2 sit under a previous sibling h2 and the repeated context would then claim
  // a nesting the document does not have.
  const kept = path.filter((entry) => entry.level < heading.level);
  return [...kept, heading];
}

/**
 * Finds the line indexes where top level list items begin, so that a list too large for
 * one chunk is cut between items rather than through the middle of one. Fence state is
 * tracked here for the same reason it is tracked in the scanner: a bullet inside an
 * embedded code sample is not an item boundary.
 */
function listItemStarts(lines: readonly string[]): number[] {
  const starts: number[] = [0];
  let open: FenceMarker | null = null;
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (open !== null) {
      if (closesFence(line, open)) open = null;
      continue;
    }
    const fence = parseFenceOpen(line);
    if (fence !== null) {
      open = fence;
      continue;
    }
    if (parseListItemStart(line) !== null) starts.push(index);
  }
  return starts;
}

function packSegments(
  lines: readonly string[],
  starts: readonly number[],
  fits: (text: string) => boolean,
): Segment[] {
  const segments: Segment[] = [];
  let segStart = starts[0] ?? 0;
  let segEnd = segStart;
  for (let g = 0; g < starts.length; g += 1) {
    const groupStart = starts[g] as number;
    const groupEnd = g + 1 < starts.length ? (starts[g + 1] as number) : lines.length;
    if (segEnd === segStart) {
      segEnd = groupEnd;
      continue;
    }
    if (fits(lines.slice(segStart, groupEnd).join('\n'))) {
      segEnd = groupEnd;
    } else {
      segments.push({ start: segStart, end: segEnd });
      segStart = groupStart;
      segEnd = groupEnd;
    }
  }
  if (segEnd > segStart) segments.push({ start: segStart, end: segEnd });
  return segments;
}

function splitDivisibleBlock(
  block: Block,
  blockIndex: number,
  fits: (text: string) => boolean,
): Piece[] {
  const lines = block.text.split('\n');
  const everyLine = lines.map((_, index) => index);
  const starts = block.kind === 'list' ? listItemStarts(lines) : everyLine;
  let segments = packSegments(lines, starts, fits);
  // Cutting between items is the preferred shape, but an item can be longer than the
  // budget on its own. In that case fall back to line boundaries for the whole block,
  // rather than leaving one honest looking chunk that is quietly over budget.
  const stillTooLarge = segments.some(
    (segment) => segment.end - segment.start > 1 && !fits(lines.slice(segment.start, segment.end).join('\n')),
  );
  if (stillTooLarge) segments = packSegments(lines, everyLine, fits);
  return segments.map((segment) => ({
    text: lines.slice(segment.start, segment.end).join('\n'),
    kind: block.kind,
    blockIndex,
    startLine: block.startLine + segment.start,
    endLine: block.startLine + segment.end - 1,
  }));
}

function splitTable(block: Block, blockIndex: number, fits: (text: string) => boolean): Piece[] {
  const shape = block.table;
  if (shape === undefined) {
    throw new ChunkerError(
      `A block of kind table on line ${block.startLine} arrived without its parsed shape. Blocks passed to the packer must come from scanBlocks in this same version of the module, because the packer needs the header and delimiter rows in order to repeat them across parts.`,
      'badInput',
      block.startLine,
    );
  }
  if (fits(block.text)) {
    return [
      {
        text: block.text,
        kind: 'table',
        blockIndex,
        startLine: block.startLine,
        endLine: block.endLine,
      },
    ];
  }

  const groups: Segment[] = [];
  let groupStart = 0;
  let groupEnd = 0;
  for (let row = 0; row < shape.rowLines.length; row += 1) {
    const candidate = renderTable(shape, shape.rowLines.slice(groupStart, row + 1));
    if (groupEnd > groupStart && !fits(candidate)) {
      groups.push({ start: groupStart, end: groupEnd });
      groupStart = row;
      groupEnd = row + 1;
      if (!fits(renderTable(shape, shape.rowLines.slice(row, row + 1)))) {
        throw oversizedTableRow(block, row);
      }
      continue;
    }
    if (groupEnd === groupStart && !fits(candidate)) throw oversizedTableRow(block, row);
    groupEnd = row + 1;
  }
  if (groupEnd > groupStart) groups.push({ start: groupStart, end: groupEnd });

  if (groups.length === 0) {
    throw new ChunkerError(
      `The table starting on line ${block.startLine} has a header row and a delimiter row that already exceed maxSize before a single body row is added, so there is no way to emit any part of it that both fits the budget and carries its column names. Raise maxSize above the size of the header, or handle this table outside the chunker, because emitting rows without the header would produce a grid of values with no column names attached.`,
      'oversizedTableRow',
      block.startLine,
    );
  }

  const firstRowLine = block.startLine + 2;
  return groups.map((group, index) => ({
    text: renderTable(shape, shape.rowLines.slice(group.start, group.end)),
    kind: 'table' as const,
    blockIndex,
    startLine: index === 0 ? block.startLine : firstRowLine + group.start,
    endLine: firstRowLine + group.end - 1,
    tablePart: { index: index + 1, total: groups.length, headerRepeated: index > 0 },
  }));
}

function oversizedTableRow(block: Block, row: number): ChunkerError {
  const line = block.startLine + 2 + row;
  return new ChunkerError(
    `Row ${row + 1} of the table starting on line ${block.startLine} does not fit in maxSize even when it is the only row in its chunk, and that row is on line ${line}. A table part is never emitted without its header row, so this row cannot be placed anywhere: the alternatives would be a chunk that is over budget or a chunk of values with no column names, and both are silent failures rather than visible ones. Raise maxSize, shorten the row, or split this table in the source document.`,
    'oversizedTableRow',
    line,
  );
}

function piecesFor(block: Block, blockIndex: number, fits: (text: string) => boolean): Piece[] {
  if (block.kind === 'table') return splitTable(block, blockIndex, fits);
  if (fits(block.text) || INDIVISIBLE.has(block.kind)) {
    return [
      {
        text: block.text,
        kind: block.kind,
        blockIndex,
        startLine: block.startLine,
        endLine: block.endLine,
      },
    ];
  }
  return splitDivisibleBlock(block, blockIndex, fits);
}

function oversizedBlockError(piece: Piece, settings: PackSettings, size: number): ChunkerError {
  const what =
    piece.kind === 'fence'
      ? 'fenced code block'
      : piece.kind === 'indentedCode'
        ? 'indented code block'
        : piece.kind === 'blockquote'
          ? 'blockquote'
          : `${piece.kind} block`;
  return new ChunkerError(
    `The ${what} starting on line ${piece.startLine} measures ${size} against a maxSize of ${settings.maxSize}, and it is never split. Splitting it would produce fragments that still parse as valid Markdown, so the damage would not show up as an error anywhere downstream: half of a code block reads as prose, and half of a quote reads as an unattributed claim. Raise maxSize, or pass onOversizedBlock: 'emit' to accept a single chunk that is over budget and is flagged with oversized set to true.`,
    'oversizedBlock',
    piece.startLine,
  );
}

export function packChunks(blocks: readonly Block[], settings: PackSettings): Chunk[] {
  const chunks: Chunk[] = [];
  let current: Piece[] = [];
  let currentPath: readonly HeadingRef[] = [];
  let currentOversized = false;
  let path: readonly HeadingRef[] = [];

  const flush = (): void => {
    if (current.length === 0) return;
    const texts = current.map((piece) => piece.text);
    const text = assemble(currentPath, texts, settings);
    const tablePart = current.find((piece) => piece.tablePart !== undefined)?.tablePart;
    chunks.push({
      text,
      size: measureChecked(settings, text),
      startLine: (current[0] as Piece).startLine,
      endLine: (current[current.length - 1] as Piece).endLine,
      blockKinds: current.map((piece) => piece.kind),
      blockIndexes: [...new Set(current.map((piece) => piece.blockIndex))],
      headingPath: currentPath,
      oversized: currentOversized,
      ...(tablePart === undefined ? {} : { tablePart }),
    });
    current = [];
    currentOversized = false;
  };

  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
    const block = blocks[blockIndex] as Block;
    // The budget is checked against the assembled chunk text rather than a sum of block
    // sizes. A custom measure such as a tokenizer is not additive across boundaries, and
    // a sum would drift from the number the caller actually cares about.
    const fitsAtCurrentDepth = (text: string): boolean =>
      measureChecked(settings, assemble(path, [text], settings)) <= settings.maxSize;

    for (const piece of piecesFor(block, blockIndex, fitsAtCurrentDepth)) {
      if (current.length > 0) {
        const candidate = assemble(currentPath, [...current.map((p) => p.text), piece.text], settings);
        if (measureChecked(settings, candidate) <= settings.maxSize) {
          current.push(piece);
          continue;
        }
        flush();
      }
      currentPath = path;
      const alone = assemble(currentPath, [piece.text], settings);
      const size = measureChecked(settings, alone);
      if (size > settings.maxSize) {
        if (settings.onOversizedBlock === 'throw') throw oversizedBlockError(piece, settings, size);
        current = [piece];
        currentOversized = true;
        flush();
        continue;
      }
      current.push(piece);
    }

    if (block.kind === 'heading' && block.headingLevel !== undefined) {
      path = pushHeading(path, { level: block.headingLevel, text: block.headingText ?? '' });
    }
  }
  flush();
  return chunks;
}

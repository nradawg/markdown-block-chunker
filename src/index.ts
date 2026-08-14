/**
 * markdown-block-chunker
 *
 * Scans Markdown into blocks and packs those blocks into size limited chunks without
 * ever cutting through a fenced code block or a table, and repeating the header row
 * whenever a table has to span more than one chunk.
 *
 * Public surface is deliberately small: scanBlocks if you want the block list, and
 * chunkMarkdown if you want chunks. Everything else is an implementation detail that
 * would become a compatibility promise the moment it were exported.
 */

import { ChunkerError, describeValue, failOptions } from './errors.js';
import { packChunks, type Chunk, type HeadingRef, type OversizedPolicy, type PackSettings } from './chunk.js';
import { scanBlocks, type Block, type ScanOptions, type UnclosedFencePolicy } from './scan.js';

export { ChunkerError, scanBlocks };
export type { ChunkerErrorCode } from './errors.js';
export type { Chunk, HeadingRef, OversizedPolicy, TablePart } from './chunk.js';
export type { Block, BlockKind, FenceInfo, ScanOptions, UnclosedFencePolicy } from './scan.js';
export type { TableShape } from './tables.js';

export interface ChunkOptions {
  /** Maximum size of a chunk, in whatever unit `measure` returns. Required. */
  readonly maxSize: number;
  /**
   * Size of a candidate chunk. Defaults to character count. Pass a tokenizer here if the
   * budget is a token budget, and note that the whole assembled chunk text is measured,
   * not the sum of its parts, because tokenizers are not additive across boundaries.
   */
  readonly measure?: (text: string) => number;
  /** Text placed between blocks inside a chunk. Defaults to a blank line. */
  readonly separator?: string;
  /**
   * Prepend the enclosing heading path to every chunk. Off by default, because it changes
   * the text of the chunk and therefore what a downstream index stores.
   */
  readonly repeatHeadings?: boolean;
  readonly onUnclosedFence?: UnclosedFencePolicy;
  readonly onOversizedBlock?: OversizedPolicy;
}

export interface ChunkResult {
  readonly chunks: readonly Chunk[];
  /** The blocks the chunks were built from, in source order. */
  readonly blocks: readonly Block[];
}

const DEFAULT_SEPARATOR = '\n\n';

export function chunkMarkdown(input: string, options: ChunkOptions): ChunkResult {
  if (typeof input !== 'string') {
    throw new ChunkerError(
      `chunkMarkdown was given ${describeValue(input)} instead of a string. It reads Markdown source text, so decode the file to a UTF-8 string first and pass that, rather than a Buffer, a stream, or an already parsed document.`,
      'badInput',
    );
  }
  const settings = resolveSettings(options);
  const scanOptions: ScanOptions = { onUnclosedFence: options.onUnclosedFence ?? 'throw' };
  const blocks = scanBlocks(input, scanOptions);
  return { chunks: packChunks(blocks, settings), blocks };
}

function resolveSettings(options: ChunkOptions): PackSettings {
  if (options === null || typeof options !== 'object') {
    failOptions(
      `chunkMarkdown was called with ${describeValue(options)} as its options, and an options object with a maxSize is required. There is deliberately no default budget: a chunk size only means something next to the model or index it is being prepared for, and a guessed default would produce chunks that look fine and are the wrong size for every consumer.`,
    );
  }

  const maxSize = options.maxSize;
  if (typeof maxSize !== 'number' || !Number.isFinite(maxSize) || !Number.isInteger(maxSize)) {
    failOptions(
      `The option maxSize must be a whole number, and it was ${describeValue(maxSize)}. It is compared directly against the value returned by measure, so a fractional or non-numeric budget makes every one of those comparisons meaningless rather than merely imprecise. Pass a whole number in the same unit your measure function returns.`,
    );
  }
  if (maxSize < 1) {
    failOptions(
      `The option maxSize must be at least 1, and it was ${maxSize}. A budget of zero or less cannot hold any block at all, so every document would fail on its first block. Pass a budget large enough for at least the longest single line you expect.`,
    );
  }

  const measure = options.measure ?? ((text: string): number => text.length);
  if (typeof measure !== 'function') {
    failOptions(
      `The option measure must be a function from a string to a number, and it was ${describeValue(options.measure)}. It is what decides whether a chunk fits, so there is no safe way to carry on without it. Leave measure out to count characters, or pass your tokenizer.`,
    );
  }

  const separator = options.separator ?? DEFAULT_SEPARATOR;
  if (typeof separator !== 'string') {
    failOptions(
      `The option separator must be a string, and it was ${describeValue(options.separator)}. It is inserted between blocks in the assembled chunk text. Leave it out to use a blank line.`,
    );
  }
  if (!separator.includes('\n')) {
    failOptions(
      `The option separator must contain at least one newline, and it was ${describeValue(separator)}. Block level Markdown is defined by line starts, so joining two blocks without a line break changes what they are: a heading followed by a paragraph on the same line becomes one long heading, and a table row glued to the next block absorbs it into the table. Use a blank line, or a single newline if you want the chunk to stay compact.`,
    );
  }

  const repeatHeadings = options.repeatHeadings ?? false;
  if (typeof repeatHeadings !== 'boolean') {
    failOptions(
      `The option repeatHeadings must be true or false, and it was ${describeValue(options.repeatHeadings)}. Leave it out to keep chunk text identical to the source.`,
    );
  }

  const onUnclosedFence = options.onUnclosedFence ?? 'throw';
  if (onUnclosedFence !== 'throw' && onUnclosedFence !== 'close') {
    failOptions(
      `The option onUnclosedFence must be either 'throw' or 'close', and it was ${describeValue(options.onUnclosedFence)}. There is no third setting that repairs the document, because an unterminated fence leaves the remaining text genuinely undecidable: it is either code missing its close or prose that gained a stray opener, and the two readings produce different chunks with no way to tell which one the author meant.`,
    );
  }

  const onOversizedBlock = options.onOversizedBlock ?? 'throw';
  if (onOversizedBlock !== 'throw' && onOversizedBlock !== 'emit') {
    failOptions(
      `The option onOversizedBlock must be either 'throw' or 'emit', and it was ${describeValue(options.onOversizedBlock)}. Use 'emit' to accept a chunk that is over budget, in which case the chunk carries oversized set to true so the condition is visible rather than silent.`,
    );
  }

  return { maxSize, measure, separator, repeatHeadings, onOversizedBlock };
}

/**
 * Renders the heading path of a chunk the way repeatHeadings would, so that a caller who
 * left repeatHeadings off can still build its own context prefix without reimplementing
 * the level rules.
 */
export function renderHeadingPath(path: readonly HeadingRef[]): string {
  return path
    .map((heading) => `${'#'.repeat(Math.min(Math.max(heading.level, 1), 6))} ${heading.text}`)
    .join('\n');
}

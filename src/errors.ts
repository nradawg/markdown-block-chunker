/**
 * One error type for the whole module, carrying a machine readable code and, where
 * a specific line of the input is at fault, the 1-based line number.
 *
 * The reason for a single type rather than several: callers of a chunker almost
 * always want the same recovery (log the document, skip it, move on), and a family
 * of error classes forces them to write an instanceof ladder that goes stale the
 * moment a new failure mode appears.
 */
export type ChunkerErrorCode =
  | 'badInput'
  | 'badOptions'
  | 'unclosedFence'
  | 'oversizedBlock'
  | 'oversizedTableRow'
  | 'badMeasurement';

export class ChunkerError extends Error {
  readonly code: ChunkerErrorCode;
  /** 1-based line number in the input, when the failure points at a specific line. */
  readonly line: number | undefined;

  constructor(message: string, code: ChunkerErrorCode, line?: number) {
    super(message);
    this.name = 'ChunkerError';
    this.code = code;
    this.line = line;
  }
}

/**
 * Describes a rejected value without printing it in full. Option values arrive from
 * config files and command lines, so an unbounded value could be a whole document,
 * and an error message that embeds a whole document is unreadable in a log.
 */
export function describeValue(value: unknown): string {
  if (typeof value === 'string') {
    const shown = value.length > 40 ? `${value.slice(0, 40)}...` : value;
    return `the string ${JSON.stringify(shown)}`;
  }
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number') return `the number ${String(value)}`;
  if (typeof value === 'boolean') return `the boolean ${String(value)}`;
  if (typeof value === 'function') return 'a function';
  if (Array.isArray(value)) return `an array of length ${value.length}`;
  return `a value of type ${typeof value}`;
}

export function failOptions(message: string): never {
  throw new ChunkerError(message, 'badOptions');
}

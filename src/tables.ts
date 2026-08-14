/**
 * GFM pipe table recognition.
 *
 * A table is the one block in this module that may be divided across chunks, and it is
 * also the one block where dividing it naively destroys information rather than merely
 * splitting it: the header row is the only place the column names appear, so the second
 * half of a split table is a grid of bare values. Everything here exists so that the
 * chunker can recognise a table precisely enough to carry its header along.
 */

import { isBlank, isThematicBreak, measureIndent, parseAtxHeading, parseFenceOpen } from './lines.js';

export interface TableShape {
  readonly headerLine: string;
  readonly delimiterLine: string;
  readonly rowLines: readonly string[];
  readonly columnCount: number;
}

/**
 * Reports whether the character at `index` is escaped by an odd number of preceding
 * backslashes. GFM makes a backslash escaped pipe a literal pipe inside a cell, so a
 * row such as `a \| b | c` has two cells and not three. Splitting on every pipe would
 * change the cell count, and a cell count mismatch is exactly what decides whether the
 * following line is a delimiter row, so this detail changes whether a table is seen at all.
 */
function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  let k = index - 1;
  while (k >= 0 && text[k] === '\\') {
    backslashes += 1;
    k -= 1;
  }
  return backslashes % 2 === 1;
}

export function containsUnescapedPipe(line: string): boolean {
  for (let k = 0; k < line.length; k += 1) {
    if (line[k] === '|' && !isEscaped(line, k)) return true;
  }
  return false;
}

/**
 * Splits a table row into trimmed cells. Leading and trailing pipes are optional in GFM
 * and are not cell separators, so they are removed before splitting rather than producing
 * empty cells at both ends.
 */
export function splitCells(line: string): string[] {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.length > 0 && text.endsWith('|') && !isEscaped(text, text.length - 1)) {
    text = text.slice(0, -1);
  }
  const cells: string[] = [];
  let buffer = '';
  for (let k = 0; k < text.length; k += 1) {
    const c = text[k] as string;
    if (c === '|' && !isEscaped(text, k)) {
      cells.push(buffer.trim());
      buffer = '';
      continue;
    }
    buffer += c;
  }
  cells.push(buffer.trim());
  return cells;
}

const DELIMITER_CELL = /^:?-+:?$/;

/**
 * A delimiter row is required to contain at least one unescaped pipe.
 *
 * This is the rule that resolves the one genuine ambiguity in the grammar. A line of
 * three hyphens under a line of text is a setext heading underline, and it is also a
 * one column delimiter row. Both readings are defensible, and a chunker cannot ask the
 * author which was meant, so it picks the reading that cannot lose data: without a pipe
 * the line is a heading underline, and the worst case is a one column table read as a
 * heading followed by a paragraph. A one column table has no column names to lose.
 */
export function isDelimiterRow(line: string, expectedColumns: number): boolean {
  if (!containsUnescapedPipe(line)) return false;
  if (measureIndent(line).width > 3) return false;
  const cells = splitCells(line);
  if (cells.length !== expectedColumns) return false;
  return cells.every((cell) => DELIMITER_CELL.test(cell));
}

/**
 * Reports whether a table begins at `index`, that is, whether that line is a header row
 * and the line after it is a matching delimiter row. Cell counts must agree exactly:
 * GFM discards a delimiter row whose width differs from the header, and so does this.
 */
export function isTableStart(lines: readonly string[], index: number): boolean {
  const header = lines[index];
  const delimiter = lines[index + 1];
  if (header === undefined || delimiter === undefined) return false;
  if (isBlank(header) || isBlank(delimiter)) return false;
  if (measureIndent(header).width > 3) return false;
  return isDelimiterRow(delimiter, splitCells(header).length);
}

/**
 * Consumes the body rows of a table that starts at `index`, returning the shape and the
 * index of the first line after it.
 *
 * A fence opener ends the table before it is examined as a row. That ordering matters:
 * a line such as ```` ```|sh ```` contains a pipe, so a body loop that only asks "does
 * this line look like a row" would keep it inside the table and the fence would never
 * open, which puts the whole code block at the mercy of whatever pipes it contains.
 */
export function scanTable(lines: readonly string[], index: number): { shape: TableShape; next: number } {
  const headerLine = lines[index] as string;
  const delimiterLine = lines[index + 1] as string;
  const rowLines: string[] = [];
  let cursor = index + 2;
  while (cursor < lines.length) {
    const line = lines[cursor] as string;
    if (isBlank(line)) break;
    if (parseFenceOpen(line) !== null) break;
    if (parseAtxHeading(line) !== null) break;
    if (isThematicBreak(line)) break;
    // A body row is required to carry a pipe. Without this the table would swallow the
    // paragraph that follows it whenever the author forgot the blank line, and every
    // sentence of that paragraph would then be repeated under a header row it never had.
    if (!containsUnescapedPipe(line)) break;
    rowLines.push(line);
    cursor += 1;
  }
  return {
    shape: {
      headerLine,
      delimiterLine,
      rowLines,
      columnCount: splitCells(headerLine).length,
    },
    next: cursor,
  };
}

export function renderTable(shape: TableShape, rows: readonly string[]): string {
  return [shape.headerLine, shape.delimiterLine, ...rows].join('\n');
}

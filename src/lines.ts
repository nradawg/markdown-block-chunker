/**
 * Line level predicates.
 *
 * Everything in this file answers a question about a single line in isolation. No
 * function here knows whether a fence is currently open, and that is deliberate:
 * the scanner is the only place that owns fence state, so there is exactly one
 * place where the rule "fence state dominates" can be got wrong, and exactly one
 * place to look when it is.
 */

export interface Indent {
  /** Indentation measured in columns, with tabs expanded to a four column stop. */
  readonly width: number;
  /** Index of the first character that is not a space or a tab. */
  readonly offset: number;
}

/**
 * Markdown indentation rules are stated in columns, not characters, because a tab
 * advances to the next four column stop. Counting characters instead makes a single
 * tab look like one column of indentation when it is worth four, which turns an
 * indented code block into a paragraph.
 */
export function measureIndent(line: string): Indent {
  let width = 0;
  let offset = 0;
  while (offset < line.length) {
    const c = line[offset];
    if (c === ' ') {
      width += 1;
      offset += 1;
    } else if (c === '\t') {
      width += 4 - (width % 4);
      offset += 1;
    } else {
      break;
    }
  }
  return { width, offset };
}

export function isBlank(line: string): boolean {
  return line.trim().length === 0;
}

export interface FenceMarker {
  readonly char: '`' | '~';
  /** Number of fence characters in the run. A closing run must be at least this long. */
  readonly length: number;
  readonly indentWidth: number;
  readonly info: string;
}

/**
 * Recognises the opening line of a fenced code block.
 *
 * Returns null for anything that is not an opener, including the two cases that a
 * naive `/^```/` test gets wrong: a line indented four or more columns, which is
 * indented code rather than a fence, and a backtick fence whose info string contains
 * another backtick, which CommonMark defines as an inline code span in a paragraph.
 * Accepting either one opens a code block whose close never arrives, and the rest of
 * the document silently becomes code.
 */
export function parseFenceOpen(line: string): FenceMarker | null {
  const { width, offset } = measureIndent(line);
  if (width > 3) return null;
  const char = line[offset];
  if (char !== '`' && char !== '~') return null;
  let length = 0;
  while (line[offset + length] === char) length += 1;
  if (length < 3) return null;
  const info = line.slice(offset + length).trim();
  if (char === '`' && info.includes('`')) return null;
  return { char, length, indentWidth: width, info };
}

/**
 * Decides whether a line closes the currently open fence.
 *
 * Three conditions have to hold together, and dropping any one of them is a real
 * bug rather than a nicety:
 *
 * 1. The run uses the same character as the opener. A tilde run inside a backtick
 *    fence is ordinary code text, and a scanner that closes on either character
 *    ends the block in the middle of a shell snippet.
 * 2. The run is at least as long as the opener. This is the entire reason a document
 *    can show fenced markdown inside a four backtick fence: the three backtick lines
 *    in the middle are content.
 * 3. Nothing but whitespace follows the run. A line with an info string is an opener,
 *    never a closer, so a fence that begins with three backticks and the word ts is
 *    not closed by another line that also carries a language tag.
 */
export function closesFence(line: string, open: FenceMarker): boolean {
  const { width, offset } = measureIndent(line);
  // A closing fence may be indented up to three columns regardless of how far the
  // opener was indented. Beyond that it is content inside the block.
  if (width > 3) return false;
  const char = line[offset];
  if (char !== open.char) return false;
  let length = 0;
  while (line[offset + length] === char) length += 1;
  if (length < open.length) return false;
  return line.slice(offset + length).trim().length === 0;
}

export interface AtxHeading {
  readonly level: number;
  readonly text: string;
}

/**
 * Recognises an ATX heading. The space after the hash run is required, so a line such
 * as #hashtag is a paragraph, and a run of seven hashes is a paragraph as well.
 */
export function parseAtxHeading(line: string): AtxHeading | null {
  const { width, offset } = measureIndent(line);
  if (width > 3) return null;
  let level = 0;
  while (line[offset + level] === '#') level += 1;
  if (level === 0 || level > 6) return null;
  const after = line[offset + level];
  if (after !== undefined && after !== ' ' && after !== '\t') return null;
  let text = line.slice(offset + level).trim();
  // A closing hash run is decoration and is not part of the heading text, but only
  // when whitespace separates it from the text, so that "# c#" keeps its trailing hash.
  const closing = /(^|[ \t])#+$/.exec(text);
  if (closing !== null) text = text.slice(0, closing.index).trim();
  return { level, text };
}

/**
 * A thematic break is three or more of the same marker character with only spaces and
 * tabs between them. It is checked before list items because a line of "- - -" satisfies
 * both, and CommonMark gives the break priority.
 */
export function isThematicBreak(line: string): boolean {
  const { width, offset } = measureIndent(line);
  if (width > 3) return false;
  const marker = line[offset];
  if (marker !== '*' && marker !== '-' && marker !== '_') return false;
  let count = 0;
  for (let k = offset; k < line.length; k += 1) {
    const c = line[k];
    if (c === marker) count += 1;
    else if (c !== ' ' && c !== '\t') return false;
  }
  return count >= 3;
}

/**
 * Returns the heading level for a setext underline, or null. A run of equals signs is
 * level one and a run of hyphens is level two. Note that a hyphen run is also a
 * thematic break, so the caller has to ask this question only when a paragraph is open.
 */
export function setextUnderlineLevel(line: string): number | null {
  const { width, offset } = measureIndent(line);
  if (width > 3) return null;
  const marker = line[offset];
  if (marker !== '=' && marker !== '-') return null;
  let k = offset;
  while (line[k] === marker) k += 1;
  const tail = line.slice(k);
  if (tail.trim().length !== 0) return null;
  return marker === '=' ? 1 : 2;
}

export function isBlockquoteStart(line: string): boolean {
  const { width, offset } = measureIndent(line);
  return width <= 3 && line[offset] === '>';
}

export interface ListItemStart {
  readonly ordered: boolean;
  /** The start number for an ordered item, or null for a bullet. */
  readonly number: number | null;
  /** True when the marker is followed by nothing, which cannot interrupt a paragraph. */
  readonly empty: boolean;
  readonly indentWidth: number;
}

export function parseListItemStart(line: string): ListItemStart | null {
  const { width, offset } = measureIndent(line);
  if (width > 3) return null;
  const rest = line.slice(offset);
  const bullet = /^([-+*])([ \t]+\S|[ \t]*$)/.exec(rest);
  if (bullet !== null) {
    return { ordered: false, number: null, empty: bullet[2]?.trim().length === 0, indentWidth: width };
  }
  const ordered = /^(\d{1,9})[.)]([ \t]+\S|[ \t]*$)/.exec(rest);
  if (ordered !== null) {
    return {
      ordered: true,
      number: Number(ordered[1]),
      empty: ordered[2]?.trim().length === 0,
      indentWidth: width,
    };
  }
  return null;
}

/**
 * Splits input into lines without keeping the terminators.
 *
 * All three line endings are normalised because a carriage return left at the end of a
 * line defeats every predicate in this file: a closing fence would carry a trailing
 * character and stop looking like a closing fence, which is exactly the failure that
 * turns a Windows authored document into one enormous code block.
 */
export function splitLines(input: string): string[] {
  const withoutBom = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  return withoutBom.split(/\r\n|\r|\n/);
}

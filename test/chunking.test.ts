import { describe, expect, it } from 'vitest';
import { ChunkerError, chunkMarkdown, renderHeadingPath, scanBlocks } from '../src/index.js';

const doc = (...lines: string[]): string => lines.join('\n');

const rich = doc(
  '# Title',
  '',
  'Intro paragraph',
  'second line.',
  '',
  '## Section',
  '',
  '| a | b |',
  '| - | - |',
  '| 1 | 2 |',
  '',
  '- item one',
  '- item two',
  '',
  '> quoted',
  '',
  '    indented code',
  '',
  '```js',
  'code | with | pipes',
  '# not a heading',
  '```',
  '',
  'Final paragraph.',
);

describe('scanning a mixed document', () => {
  it('produces one block per structure, in source order', () => {
    expect(scanBlocks(rich).map((b) => b.kind)).toEqual([
      'heading',
      'paragraph',
      'heading',
      'table',
      'list',
      'blockquote',
      'indentedCode',
      'fence',
      'paragraph',
    ]);
  });

  it('loses no content and duplicates none', () => {
    const fromBlocks = scanBlocks(rich)
      .flatMap((b) => b.text.split('\n'))
      .filter((line) => line.trim() !== '');
    const fromSource = rich.split('\n').filter((line) => line.trim() !== '');
    expect(fromBlocks).toEqual(fromSource);
  });

  it('reports 1-based line numbers that match the source', () => {
    const blocks = scanBlocks(rich);
    const lines = rich.split('\n');
    for (const block of blocks) {
      expect(lines[block.startLine - 1]).toBe(block.text.split('\n')[0]);
      expect(lines[block.endLine - 1]).toBe(block.text.split('\n').slice(-1)[0]);
    }
  });

  it('beats a naive blank line splitter on the fenced block', () => {
    const naive = rich.split('\n\n').filter((piece) => piece.trim() !== '');
    const fenceBlocks = scanBlocks(rich).filter((b) => b.kind === 'fence');
    expect(fenceBlocks).toHaveLength(1);
    expect(naive.some((piece) => piece.includes('# not a heading') && !piece.includes('```js'))).toBe(
      false,
    );
    expect(fenceBlocks[0]?.text.split('\n')).toHaveLength(4);
  });
});

describe('packing', () => {
  it('returns nothing for an empty document', () => {
    const { chunks, blocks } = chunkMarkdown('', { maxSize: 100 });
    expect(chunks).toEqual([]);
    expect(blocks).toEqual([]);
  });

  it('returns nothing for a document of only blank lines', () => {
    expect(chunkMarkdown('\n\n   \n\t\n', { maxSize: 100 }).chunks).toEqual([]);
  });

  it('puts everything in one chunk when the budget allows', () => {
    const { chunks } = chunkMarkdown(rich, { maxSize: 10_000 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.blockKinds).toHaveLength(9);
  });

  it('fills chunks greedily and stays inside the budget', () => {
    const { chunks } = chunkMarkdown(rich, { maxSize: 120 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.size).toBeLessThanOrEqual(120);
    }
  });

  it('records which blocks went into each chunk', () => {
    const { chunks } = chunkMarkdown(doc('one', '', 'two', '', 'three'), { maxSize: 9 });
    expect(chunks.map((c) => c.blockIndexes)).toEqual([[0, 1], [2]]);
  });

  it('never joins two blocks without a line break between them', () => {
    const { chunks } = chunkMarkdown(doc('# Title', '', 'body'), { maxSize: 100 });
    expect(chunks[0]?.text).toBe('# Title\n\nbody');
  });

  it('honours a custom separator', () => {
    const { chunks } = chunkMarkdown(doc('# Title', '', 'body'), { maxSize: 100, separator: '\n' });
    expect(chunks[0]?.text).toBe('# Title\nbody');
  });
});

describe('indivisible blocks', () => {
  it('throws rather than cutting a fenced code block in half', () => {
    let caught: unknown;
    try {
      chunkMarkdown(doc('```js', 'a'.repeat(60), '```'), { maxSize: 30 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ChunkerError);
    expect((caught as ChunkerError).code).toBe('oversizedBlock');
    expect((caught as ChunkerError).message).toContain('fenced code block');
    expect((caught as ChunkerError).line).toBe(1);
  });

  it('emits an over budget chunk and flags it when asked to', () => {
    const { chunks } = chunkMarkdown(doc('```js', 'a'.repeat(60), '```'), {
      maxSize: 30,
      onOversizedBlock: 'emit',
    });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.oversized).toBe(true);
    expect(chunks[0]?.size).toBeGreaterThan(30);
    expect(chunks[0]?.text).toContain('```');
  });

  it('never splits an indented code block', () => {
    expect(() =>
      chunkMarkdown(doc('    ' + 'a'.repeat(40), '    ' + 'b'.repeat(40)), { maxSize: 30 }),
    ).toThrow(/indented code block/);
  });

  it('never splits a blockquote', () => {
    expect(() =>
      chunkMarkdown(doc('> ' + 'a'.repeat(40), '> ' + 'b'.repeat(40)), { maxSize: 30 }),
    ).toThrow(/blockquote/);
  });
});

describe('divisible blocks', () => {
  it('splits an oversized paragraph at line boundaries', () => {
    const line = 'w'.repeat(20);
    const { chunks } = chunkMarkdown(doc(line, line, line, line), { maxSize: 45 });
    expect(chunks).toHaveLength(2);
    for (const chunk of chunks) {
      expect(chunk.size).toBeLessThanOrEqual(45);
      expect(chunk.text.split('\n')).toHaveLength(2);
    }
  });

  it('splits an oversized list between items, not through one', () => {
    const { chunks } = chunkMarkdown(
      doc('- alpha aaaaaaaaaaaaaaaa', '- bravo bbbbbbbbbbbbbbbb', '- charlie cccccccccccccc'),
      { maxSize: 50 },
    );
    expect(chunks).toHaveLength(2);
    for (const chunk of chunks) {
      expect(chunk.text.startsWith('- ')).toBe(true);
    }
  });

  it('falls back to line boundaries when a single list item is too large', () => {
    const { chunks } = chunkMarkdown(doc('- one', '  ' + 'x'.repeat(30), '  ' + 'y'.repeat(30)), {
      maxSize: 40,
    });
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.size).toBeLessThanOrEqual(40);
    }
  });

  it('reports the source lines a split piece came from', () => {
    const line = 'w'.repeat(20);
    const { chunks } = chunkMarkdown(doc(line, line, line, line), { maxSize: 45 });
    expect(chunks[0]).toMatchObject({ startLine: 1, endLine: 2 });
    expect(chunks[1]).toMatchObject({ startLine: 3, endLine: 4 });
  });
});

describe('heading context', () => {
  const sectioned = doc('# One', '', 'para1', '', '## Two', '', 'para2', '', '# Three', '', 'para3');

  it('tracks the enclosing headings at the start of each chunk', () => {
    const { chunks } = chunkMarkdown(sectioned, { maxSize: 10 });
    const texts = chunks.map((c) => c.text);
    const para2 = chunks[texts.indexOf('para2')];
    expect(para2?.headingPath.map((h) => h.text)).toEqual(['One', 'Two']);
  });

  it('closes a section when a heading of the same level arrives', () => {
    const { chunks } = chunkMarkdown(sectioned, { maxSize: 10 });
    const texts = chunks.map((c) => c.text);
    const para3 = chunks[texts.indexOf('para3')];
    expect(para3?.headingPath.map((h) => h.text)).toEqual(['Three']);
  });

  it('reads a setext heading as a heading with the right level', () => {
    const blocks = scanBlocks(doc('Section title', '=============', '', 'body'));
    expect(blocks[0]?.headingLevel).toBe(1);
    expect(blocks[0]?.headingText).toBe('Section title');
  });

  it('strips a closing hash run from an ATX heading', () => {
    expect(scanBlocks('## Title ##')[0]?.headingText).toBe('Title');
    expect(scanBlocks('## c# ##')[0]?.headingText).toBe('c#');
  });

  it('prepends the heading path when repeatHeadings is on', () => {
    const { chunks } = chunkMarkdown(doc('# One', '', '## Two', '', 'bodybodybodybody'), {
      maxSize: 30,
      repeatHeadings: true,
    });
    const last = chunks[chunks.length - 1];
    expect(last?.text).toBe('# One\n## Two\n\nbodybodybodybody');
    expect(last?.size).toBeLessThanOrEqual(30);
  });

  it('leaves chunk text identical to the source when repeatHeadings is off', () => {
    const { chunks } = chunkMarkdown(doc('# One', '', '## Two', '', 'bodybodybodybody'), {
      maxSize: 30,
    });
    expect(chunks[chunks.length - 1]?.text).toBe('bodybodybodybody');
  });

  it('renders a heading path the same way the option does', () => {
    expect(renderHeadingPath([{ level: 1, text: 'A' }, { level: 3, text: 'B' }])).toBe('# A\n### B');
  });
});

describe('option validation', () => {
  it('rejects a non-string document', () => {
    expect(() => chunkMarkdown(Buffer.from('# hi') as unknown as string, { maxSize: 10 })).toThrow(
      /decode the file/,
    );
  });

  it('rejects a missing options object', () => {
    expect(() => chunkMarkdown('# hi', undefined as unknown as { maxSize: number })).toThrow(
      /maxSize is required/,
    );
  });

  it('rejects a fractional maxSize', () => {
    expect(() => chunkMarkdown('# hi', { maxSize: 10.5 })).toThrow(/whole number/);
  });

  it('rejects a maxSize below one', () => {
    expect(() => chunkMarkdown('# hi', { maxSize: 0 })).toThrow(/at least 1/);
  });

  it('rejects a separator with no newline', () => {
    expect(() => chunkMarkdown('# hi', { maxSize: 10, separator: ' ' })).toThrow(
      /at least one newline/,
    );
  });

  it('rejects an unknown onUnclosedFence value', () => {
    expect(() =>
      chunkMarkdown('# hi', { maxSize: 10, onUnclosedFence: 'guess' as unknown as 'throw' }),
    ).toThrow(/'throw' or 'close'/);
  });

  it('rejects an unknown onOversizedBlock value', () => {
    expect(() =>
      chunkMarkdown('# hi', { maxSize: 10, onOversizedBlock: 'split' as unknown as 'throw' }),
    ).toThrow(/'throw' or 'emit'/);
  });

  it('rejects a measure that is not a function', () => {
    expect(() =>
      chunkMarkdown('# hi', { maxSize: 10, measure: 4 as unknown as (t: string) => number }),
    ).toThrow(/must be a function/);
  });

  it('reports a ChunkerError with code badOptions', () => {
    let caught: unknown;
    try {
      chunkMarkdown('# hi', { maxSize: -1 });
    } catch (error) {
      caught = error;
    }
    expect((caught as ChunkerError).code).toBe('badOptions');
  });
});

describe('the measure function', () => {
  it('uses a custom unit for the budget', () => {
    const words = (text: string): number => text.split(/\s+/).filter(Boolean).length;
    const { chunks } = chunkMarkdown(doc('one two three', '', 'four five six'), {
      maxSize: 3,
      measure: words,
    });
    expect(chunks).toHaveLength(2);
  });

  it('refuses a measure that returns NaN instead of silently fitting everything', () => {
    let caught: unknown;
    try {
      chunkMarkdown(rich, { maxSize: 10, measure: () => Number.NaN });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ChunkerError);
    expect((caught as ChunkerError).code).toBe('badMeasurement');
  });

  it('refuses a measure that returns a negative count', () => {
    expect(() => chunkMarkdown(rich, { maxSize: 10, measure: () => -1 })).toThrow(
      /finite number of zero or more/,
    );
  });

  it('measures the assembled chunk, not the sum of its blocks', () => {
    const seen: string[] = [];
    chunkMarkdown(doc('aaa', '', 'bbb'), {
      maxSize: 100,
      measure: (text) => {
        seen.push(text);
        return text.length;
      },
    });
    expect(seen).toContain('aaa\n\nbbb');
  });
});

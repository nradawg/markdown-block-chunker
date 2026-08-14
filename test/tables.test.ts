import { describe, expect, it } from 'vitest';
import { ChunkerError, chunkMarkdown, scanBlocks } from '../src/index.js';

const doc = (...lines: string[]): string => lines.join('\n');

describe('recognising a table', () => {
  it('reads a header, a delimiter, and the rows under it', () => {
    const blocks = scanBlocks(doc('| a | b |', '| - | - |', '| 1 | 2 |', '| 3 | 4 |'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe('table');
    expect(blocks[0]?.table?.columnCount).toBe(2);
    expect(blocks[0]?.table?.rowLines).toHaveLength(2);
  });

  it('accepts rows without leading and trailing pipes', () => {
    const blocks = scanBlocks(doc('a | b', '--- | ---', '1 | 2'));
    expect(blocks[0]?.kind).toBe('table');
    expect(blocks[0]?.table?.columnCount).toBe(2);
  });

  it('accepts alignment colons in the delimiter row', () => {
    const blocks = scanBlocks(doc('| a | b | c |', '| :-- | --: | :-: |', '| 1 | 2 | 3 |'));
    expect(blocks[0]?.kind).toBe('table');
    expect(blocks[0]?.table?.columnCount).toBe(3);
  });

  it('does not count an escaped pipe as a cell separator', () => {
    const blocks = scanBlocks(doc('| a \\| b | c |', '| --- | --- |', '| 1 | 2 |'));
    expect(blocks[0]?.kind).toBe('table');
    expect(blocks[0]?.table?.columnCount).toBe(2);
  });

  it('rejects a delimiter row whose cell count differs from the header', () => {
    const blocks = scanBlocks(doc('| a | b |', '| - | - | - |', '| 1 | 2 |'));
    expect(blocks.some((b) => b.kind === 'table')).toBe(false);
  });

  it('rejects a delimiter cell that has no dash', () => {
    const blocks = scanBlocks(doc('| a | b |', '| : | : |', '| 1 | 2 |'));
    expect(blocks.some((b) => b.kind === 'table')).toBe(false);
  });

  it('rejects a delimiter row indented four columns', () => {
    const blocks = scanBlocks(doc('| a | b |', '    | - | - |'));
    expect(blocks.some((b) => b.kind === 'table')).toBe(false);
  });

  it('reads a hyphen run with no pipe as a setext underline, not a one column table', () => {
    const blocks = scanBlocks(doc('Title', '---', '', 'body'));
    expect(blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph']);
    expect(blocks[0]?.headingLevel).toBe(2);
  });

  it('lets a table interrupt a paragraph', () => {
    const blocks = scanBlocks(doc('lead in text', '| a | b |', '| - | - |', '| 1 | 2 |'));
    expect(blocks.map((b) => b.kind)).toEqual(['paragraph', 'table']);
    expect(blocks[0]?.text).toBe('lead in text');
  });
});

describe('where a table ends', () => {
  it('ends at a blank line', () => {
    const blocks = scanBlocks(doc('| a | b |', '| - | - |', '| 1 | 2 |', '', 'after'));
    expect(blocks.map((b) => b.kind)).toEqual(['table', 'paragraph']);
    expect(blocks[0]?.table?.rowLines).toHaveLength(1);
  });

  it('ends at a line with no unescaped pipe', () => {
    const blocks = scanBlocks(doc('| a | b |', '| - | - |', '| 1 | 2 |', 'plain sentence'));
    expect(blocks.map((b) => b.kind)).toEqual(['table', 'paragraph']);
  });

  it('ends at a fence opener even when that opener contains a pipe', () => {
    const blocks = scanBlocks(
      doc('| a | b |', '| - | - |', '| 1 | 2 |', '```sh|bash', 'echo hi', '```'),
    );
    expect(blocks.map((b) => b.kind)).toEqual(['table', 'fence']);
    expect(blocks[0]?.table?.rowLines).toHaveLength(1);
  });

  it('ends at a heading', () => {
    const blocks = scanBlocks(doc('| a | b |', '| - | - |', '| 1 | 2 |', '# Next'));
    expect(blocks.map((b) => b.kind)).toEqual(['table', 'heading']);
  });

  it('ends at a thematic break', () => {
    const blocks = scanBlocks(doc('| a | b |', '| - | - |', '| 1 | 2 |', '***'));
    expect(blocks.map((b) => b.kind)).toEqual(['table', 'thematicBreak']);
  });

  it('reports the correct source line range', () => {
    const blocks = scanBlocks(doc('intro', '', '| a | b |', '| - | - |', '| 1 | 2 |', '', 'tail'));
    const table = blocks.find((b) => b.kind === 'table');
    expect(table?.startLine).toBe(3);
    expect(table?.endLine).toBe(5);
  });
});

const wideTable = doc(
  '| Name | Qty |',
  '| --- | --- |',
  '| aa | 1 |',
  '| bb | 2 |',
  '| cc | 3 |',
  '| dd | 4 |',
);

describe('splitting a table repeats the header', () => {
  it('produces more than one part when the table exceeds the budget', () => {
    const { chunks } = chunkMarkdown(wideTable, { maxSize: 50 });
    expect(chunks.length).toBeGreaterThan(1);
  });

  it('starts every part with the header row and the delimiter row', () => {
    const { chunks } = chunkMarkdown(wideTable, { maxSize: 50 });
    for (const chunk of chunks) {
      const lines = chunk.text.split('\n');
      expect(lines[0]).toBe('| Name | Qty |');
      expect(lines[1]).toBe('| --- | --- |');
    }
  });

  it('keeps the column names on the continuation part, which is the whole point', () => {
    const { chunks } = chunkMarkdown(wideTable, { maxSize: 50 });
    const last = chunks[chunks.length - 1];
    expect(last?.text).toContain('Name');
    expect(last?.text).toContain('Qty');
    expect(last?.text).toContain('| dd | 4 |');
  });

  it('reports the part number and the total', () => {
    const { chunks } = chunkMarkdown(wideTable, { maxSize: 50 });
    expect(chunks[0]?.tablePart).toEqual({ index: 1, total: chunks.length, headerRepeated: false });
    expect(chunks[chunks.length - 1]?.tablePart?.headerRepeated).toBe(true);
  });

  it('emits every body row exactly once across the parts', () => {
    const { chunks } = chunkMarkdown(wideTable, { maxSize: 50 });
    const body = chunks
      .flatMap((chunk) => chunk.text.split('\n'))
      .filter((line) => line !== '| Name | Qty |' && line !== '| --- | --- |');
    expect(body).toEqual(['| aa | 1 |', '| bb | 2 |', '| cc | 3 |', '| dd | 4 |']);
  });

  it('keeps every part inside the budget', () => {
    const { chunks } = chunkMarkdown(wideTable, { maxSize: 50 });
    for (const chunk of chunks) {
      expect(chunk.size).toBeLessThanOrEqual(50);
      expect(chunk.oversized).toBe(false);
    }
  });

  it('does not split a table that already fits', () => {
    const { chunks } = chunkMarkdown(wideTable, { maxSize: 500 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.tablePart).toBeUndefined();
  });

  it('gives every part the same column count as the header', () => {
    const { chunks, blocks } = chunkMarkdown(wideTable, { maxSize: 50 });
    const columns = blocks[0]?.table?.columnCount;
    for (const chunk of chunks) {
      const header = chunk.text.split('\n')[0] ?? '';
      expect(header.split('|').filter((cell) => cell.trim() !== '')).toHaveLength(columns ?? 0);
    }
  });
});

describe('tables that cannot be placed', () => {
  it('throws when one row plus the header exceeds the budget', () => {
    const long = `| ${'x'.repeat(80)} | 1 |`;
    let caught: unknown;
    try {
      chunkMarkdown(doc('| a | b |', '| - | - |', long), { maxSize: 50 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ChunkerError);
    expect((caught as ChunkerError).code).toBe('oversizedTableRow');
    expect((caught as ChunkerError).message).toContain('column names');
  });

  it('throws when the header alone exceeds the budget', () => {
    let caught: unknown;
    try {
      chunkMarkdown(doc('| a | b |', '| - | - |'), { maxSize: 5 });
    } catch (error) {
      caught = error;
    }
    expect((caught as ChunkerError).code).toBe('oversizedTableRow');
  });

  it('does not fall back to emitting headerless rows under onOversizedBlock emit', () => {
    const long = `| ${'x'.repeat(80)} | 1 |`;
    expect(() =>
      chunkMarkdown(doc('| a | b |', '| - | - |', long), { maxSize: 50, onOversizedBlock: 'emit' }),
    ).toThrow(ChunkerError);
  });
});

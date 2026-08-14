import { describe, expect, it } from 'vitest';
import { ChunkerError, scanBlocks } from '../src/index.js';

const doc = (...lines: string[]): string => lines.join('\n');

describe('fence state dominates every other rule', () => {
  it('does not report a heading for a hash inside a fence', () => {
    const blocks = scanBlocks(doc('```', '# Not a heading', '```', '', '# Real heading'));
    const headings = blocks.filter((b) => b.kind === 'heading');
    expect(headings).toHaveLength(1);
    expect(headings[0]?.headingText).toBe('Real heading');
  });

  it('does not report a table for pipe rows inside a fence', () => {
    const blocks = scanBlocks(doc('```', '| a | b |', '| - | - |', '| 1 | 2 |', '```'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe('fence');
  });

  it('does not report a thematic break inside a fence', () => {
    const blocks = scanBlocks(doc('```', '---', '***', '```'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe('fence');
  });

  it('does not report a list for bullet lines inside a fence', () => {
    const blocks = scanBlocks(doc('```diff', '- removed', '+ added', '```'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe('fence');
  });

  it('does not report a blockquote for an angle bracket inside a fence', () => {
    const blocks = scanBlocks(doc('```', '> quoted in code', '```'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe('fence');
  });

  it('keeps a blank line inside a fence in the same block', () => {
    const blocks = scanBlocks(doc('```', 'first', '', 'second', '```'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.text).toContain('\n\n');
  });

  it('does not report a setext heading for a hyphen run inside a fence', () => {
    const blocks = scanBlocks(doc('```', 'Title', '---', '```'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe('fence');
  });
});

describe('closing fences must match the opener', () => {
  it('does not close a four backtick fence with three backticks', () => {
    const blocks = scanBlocks(doc('````md', '```js', 'inner', '```', '````'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.text).toContain('inner');
    expect(blocks[0]?.fence?.closed).toBe(true);
  });

  it('does not close a backtick fence with a tilde run', () => {
    const blocks = scanBlocks(doc('```', '~~~', 'still code', '```'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.text).toContain('still code');
  });

  it('does not close a tilde fence with a backtick run', () => {
    const blocks = scanBlocks(doc('~~~', '```', 'still code', '~~~'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.fence?.char).toBe('~');
  });

  it('closes on a run longer than the opener', () => {
    const blocks = scanBlocks(doc('```', 'x', '`````', 'after'));
    expect(blocks.map((b) => b.kind)).toEqual(['fence', 'paragraph']);
  });

  it('does not close on a run that carries an info string', () => {
    const blocks = scanBlocks(doc('```js', 'a', '``` js', 'b', '```'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.text).toContain('b');
  });

  it('closes when the closing run is indented up to three columns', () => {
    const blocks = scanBlocks(doc('```', 'x', '   ```', 'after'));
    expect(blocks.map((b) => b.kind)).toEqual(['fence', 'paragraph']);
  });

  it('does not close when the closing run is indented four columns', () => {
    const blocks = scanBlocks(doc('```', 'x', '    ```'), { onUnclosedFence: 'close' });
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.fence?.closed).toBe(false);
  });

  it('records the opener length and info string', () => {
    const blocks = scanBlocks(doc('~~~~ python title="x"', 'code', '~~~~'));
    expect(blocks[0]?.fence).toMatchObject({ char: '~', length: 4, info: 'python title="x"' });
  });
});

describe('what is not a fence opener', () => {
  it('treats a run indented four columns as indented code', () => {
    const blocks = scanBlocks(doc('    ```js', '    code', '    ```'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe('indentedCode');
  });

  it('treats a tab indented run as indented code', () => {
    const blocks = scanBlocks(doc('\t```js', '\tcode', '\t```'));
    expect(blocks[0]?.kind).toBe('indentedCode');
  });

  it('rejects a backtick fence whose info string contains a backtick', () => {
    const blocks = scanBlocks(doc('``` `x`', 'plain text'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe('paragraph');
  });

  it('accepts a tilde fence whose info string contains a backtick', () => {
    const blocks = scanBlocks(doc('~~~ `x`', 'code', '~~~'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.kind).toBe('fence');
  });

  it('rejects a run of two backticks', () => {
    const blocks = scanBlocks(doc('``', 'plain'));
    expect(blocks[0]?.kind).toBe('paragraph');
  });

  it('does not treat a hash inside indented code as a heading', () => {
    const blocks = scanBlocks(doc('    # not a heading', '    | a | b |', '', 'after'));
    expect(blocks.map((b) => b.kind)).toEqual(['indentedCode', 'paragraph']);
  });
});

describe('unterminated fences', () => {
  it('throws by default and names the opening line', () => {
    let caught: unknown;
    try {
      scanBlocks(doc('intro', '', '```js', 'never closed'));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ChunkerError);
    expect((caught as ChunkerError).code).toBe('unclosedFence');
    expect((caught as ChunkerError).line).toBe(3);
    expect((caught as ChunkerError).message).toContain('onUnclosedFence');
  });

  it('closes at end of document when asked to', () => {
    const blocks = scanBlocks(doc('```js', 'never closed'), { onUnclosedFence: 'close' });
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.fence?.closed).toBe(false);
    expect(blocks[0]?.endLine).toBe(2);
  });
});

describe('line endings', () => {
  it('recognises a closing fence after a carriage return line ending', () => {
    const blocks = scanBlocks('```js\r\ncode\r\n```\r\n\r\nafter\r\n');
    expect(blocks.map((b) => b.kind)).toEqual(['fence', 'paragraph']);
  });

  it('recognises a closing fence with old style carriage return endings', () => {
    const blocks = scanBlocks('```\rcode\r```\r\rafter');
    expect(blocks.map((b) => b.kind)).toEqual(['fence', 'paragraph']);
  });

  it('strips a byte order mark before scanning', () => {
    const blocks = scanBlocks('﻿# Title');
    expect(blocks[0]?.kind).toBe('heading');
    expect(blocks[0]?.headingText).toBe('Title');
  });
});

describe('fences nested inside other blocks', () => {
  it('keeps a list intact when an embedded fence contains a hash at the margin', () => {
    const blocks = scanBlocks(
      doc('- item', '', '  ```text', '# not a heading', '  ```', '', 'after'),
    );
    expect(blocks.map((b) => b.kind)).toEqual(['list', 'paragraph']);
    expect(blocks.some((b) => b.kind === 'heading')).toBe(false);
  });

  it('does not let a list swallow a fence at the left margin', () => {
    const blocks = scanBlocks(doc('- item', '```js', 'code', '```'));
    expect(blocks.map((b) => b.kind)).toEqual(['list', 'fence']);
  });

  it('ends a list at a heading that is genuinely outside any fence', () => {
    const blocks = scanBlocks(doc('- item', '# Heading'));
    expect(blocks.map((b) => b.kind)).toEqual(['list', 'heading']);
  });
});

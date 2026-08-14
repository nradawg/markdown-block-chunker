# markdown-block-chunker

Split Markdown into size limited chunks without ever cutting through a fenced code block or a table, and repeat the header row whenever a table has to span more than one chunk.

```ts
import { chunkMarkdown } from 'markdown-block-chunker';

const { chunks, blocks } = chunkMarkdown(source, {
  maxSize: 1200,              // required, in whatever unit measure returns
  measure: countTokens,       // optional, defaults to character count
  repeatHeadings: true,       // prepend the enclosing heading path to each chunk
});

for (const chunk of chunks) {
  chunk.text;                 // the chunk itself
  chunk.size;                 // measure(chunk.text)
  chunk.headingPath;          // [{ level: 1, text: 'API' }, { level: 2, text: 'Errors' }]
  chunk.startLine;            // 1-based line in the source
  chunk.tablePart;            // { index: 2, total: 3, headerRepeated: true } on a split table
}
```

`scanBlocks(source)` is exported separately if you want the block list without the packing.

## The rule that has to come first

Almost every block level pattern in Markdown is a line prefix, and almost every one of those prefixes is ordinary content inside a code block:

````
```python
# compute the ratio
data = a | b          # a heading and a table row, if you ask in the wrong order
---
```
````

A scanner that asks "is this line a heading" before it asks "am I inside a fence" will report a heading here, a table there, and a thematic break in between. None of that is an error. Every fragment it produces is well formed Markdown, the block list looks plausible, and the failure only surfaces much later as an answer built from a comment that was never prose.

So fence state is the first question asked on every line, and it is the only state the scanner carries. There is exactly one loop in `src/scan.ts` where that ordering lives, which means there is exactly one place to get it wrong and exactly one place to look.

## Closing a fence is not "the next line of backticks"

Three conditions have to hold together, and each one is a real document that breaks if you drop it.

**Same character.** A tilde run does not close a backtick fence. Shell and config samples contain `~~~` often enough that closing on either character ends the block partway through and turns the remainder of the snippet into prose.

**At least as long as the opener.** This is how any document that shows fenced Markdown is written: a four backtick fence wrapping three backtick examples. A scanner that closes on the first run of three cuts the outer block at the first inner example, and the rest of the inner example becomes a top level code block with the wrong language.

**Nothing but whitespace after the run.** A line carrying an info string is an opener, never a closer. Without this rule, two consecutive fenced samples in a row collapse into one block plus a floating tail.

There are two more cases that look like fences and are not. A run indented four or more columns is indented code, so treating it as an opener starts a block whose close at column zero never matches and the rest of the document becomes code. And a backtick fence whose info string contains another backtick is, by CommonMark, an inline code span in a paragraph.

An unterminated fence is not resolved by guessing. The remaining text is either code that lost its close or prose that gained a stray opener, and the two readings produce entirely different chunks. `scanBlocks` throws with the line number of the opener, and `onUnclosedFence: 'close'` selects the CommonMark reading explicitly.

## Why a split table is worse than a split paragraph

A table is divisible, but only along one axis and only with a repair applied at every cut. The header row is the only place the column names appear. Cut a table between rows twenty and twenty one and the second chunk is a grid of values with nothing to attach them to:

```
| 4.2 | 118 | 0.03 |
| 4.9 | 121 | 0.07 |
```

That is worse than losing the rows outright, because the numbers are real. A retrieval system will surface them and a reader has no way to know that the first column was a pH reading and not a price. Half a paragraph is visibly half a paragraph. Half a table looks complete.

Every part after the first therefore repeats the header row and the delimiter row verbatim, and every part is sized so that header, delimiter, and rows fit the budget together. When one row plus the header cannot fit, the module throws rather than choosing between an over budget chunk and a headerless one, because both of those are silent.

Recognising the table precisely enough to do that needs two details that are easy to skip:

- **Escaped pipes.** GFM makes `\|` a literal pipe inside a cell, so `a \| b | c` has two cells. Splitting on every pipe changes the cell count, and the cell count is what decides whether the next line is a delimiter row at all. Get this wrong and the table is not recognised, so it is packed as a paragraph and split anywhere.
- **The delimiter row must contain an unescaped pipe.** This resolves the one genuine ambiguity in the grammar: a line of three hyphens under a line of text is a setext heading underline, and it is also a one column delimiter row. Both readings are defensible and there is nobody to ask, so the module takes the one that cannot lose anything. Without a pipe it is a heading, and the worst case is a one column table read as a heading plus a paragraph. A one column table has no column names to lose.

A table also ends at a fence opener before that line is examined as a row, which matters because an opener can contain a pipe. Asking "does this look like a row" first keeps the fence closed and hands the whole code block to the table.

## What else is indivisible

Code blocks (fenced and indented) and blockquotes are never split, for the same reason as tables: the fragments still parse. Half a code block reads as prose and half a quote reads as an unattributed claim. If one of them exceeds `maxSize`, `chunkMarkdown` throws with the line number, and `onOversizedBlock: 'emit'` accepts a single over budget chunk with `oversized: true` set on it so the condition stays visible.

Paragraphs and lists are split when they have to be. A list is cut between top level items first, and falls back to line boundaries only when a single item is larger than the budget. Fence state is tracked while finding those item boundaries too, because a bullet inside an embedded code sample is not an item boundary.

## Sizing

`measure` receives the assembled chunk text, not each block separately, because tokenizers are not additive across boundaries and a sum drifts from the number the caller actually compares against. It defaults to character count.

A measure that returns `NaN` is rejected rather than tolerated. `NaN` makes every budget comparison false, so nothing would ever look too large and the module would return the entire document as one chunk while reporting that it fits.

`separator` must contain a newline. Block level Markdown is defined by line starts, so joining two blocks without one changes what they are: a heading followed by a paragraph on the same line is one long heading.

## Known limitations

**Blockquotes are opaque.** A quote is scanned as one block and its contents are not parsed, so a table inside a blockquote is not recognised as a table and will not get header repetition. It also means a blank line ends the quote, including a blank line inside a fenced block that was opened inside the quote.

**HTML blocks are not recognised.** A run of raw HTML is scanned as a paragraph, so a `<pre>` block containing hashes or pipes can produce headings and tables that are not there. This is the one remaining place where the precedence guarantee above does not hold.

**Link reference definitions and footnotes are not distinguished** from the paragraphs they sit in, so a definition can end up in a different chunk than the text that uses it.

**List item boundaries are found at the top level only.** A nested list is not a cut point, so a single top level item with a long sublist is split at line boundaries rather than between the nested items.

**Setext headings win over one column tables**, as described above. If your document has a genuine one column table written without pipes in the delimiter row, add the pipes.

**Chunk sizes are measured on the assembled text**, which includes the separator and, when `repeatHeadings` is on, the heading prefix. If you post process the chunk text before indexing it, measure it again.

This module has not been through an adversarial review yet. The tests are the argument, not a review.

## Test

```bash
npm install
npm test   # 94 tests: fence precedence, closing fence matching, table recognition, header repetition
```

## License

MIT

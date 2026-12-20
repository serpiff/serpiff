import { describe, expect, it } from 'vitest';

import type { DiffRow, RenderedBlock, RenderedRow, RowKind } from '../api/types';
import { rawRowsSignature, renderedRowsSignature } from './rowsSignature';

function diffRow(kind: RowKind, leftNum: number | null, rightNum: number | null, text = ''): DiffRow {
  return {
    left: leftNum === null ? null : { number: leftNum, text },
    right: rightNum === null ? null : { number: rightNum, text },
    kind,
  };
}

describe('rawRowsSignature', () => {
  it('two DISTINCT arrays with identical content yield the same signature', () => {
    const a = [diffRow('context', 1, 1, 'foo'), diffRow('added', null, 2, 'bar')];
    const b = [diffRow('context', 1, 1, 'foo'), diffRow('added', null, 2, 'bar')];
    expect(rawRowsSignature(a)).toBe(rawRowsSignature(b));
  });

  it('a different kind yields a different signature', () => {
    const a = [diffRow('context', 1, 1, 'foo')];
    const b = [diffRow('modified', 1, 1, 'foo')];
    expect(rawRowsSignature(a)).not.toBe(rawRowsSignature(b));
  });

  it('a different line number (either side) yields a different signature', () => {
    const a = [diffRow('context', 1, 1, 'foo')];
    const b = [diffRow('context', 2, 1, 'foo')];
    const c = [diffRow('context', 1, 2, 'foo')];
    expect(rawRowsSignature(a)).not.toBe(rawRowsSignature(b));
    expect(rawRowsSignature(a)).not.toBe(rawRowsSignature(c));
  });

  it('a different text (either side) yields a different signature', () => {
    const a = [diffRow('context', 1, 1, 'foo')];
    const b = [diffRow('context', 1, 1, 'bar')];
    expect(rawRowsSignature(a)).not.toBe(rawRowsSignature(b));
  });

  it('a null side is distinct from a present one, even with the field-separator trick', () => {
    // Without a distinct "absent" marker, a null left side could collide
    // with a present left side whose own fields happen to join into the
    // same string another row's fields would.
    const withLeft = [diffRow('context', 1, 1, 'foo')];
    const withoutLeft = [diffRow('added', null, 1, 'foo')];
    expect(rawRowsSignature(withLeft)).not.toBe(rawRowsSignature(withoutLeft));
  });

  it('an added or removed row changes the signature (row count differs)', () => {
    const a = [diffRow('context', 1, 1, 'foo')];
    const b = [diffRow('context', 1, 1, 'foo'), diffRow('added', null, 2, 'bar')];
    expect(rawRowsSignature(a)).not.toBe(rawRowsSignature(b));
  });

  it('memoizes per array identity — mutating the array in place afterward does not change the cached signature', () => {
    const rows = [diffRow('context', 1, 1, 'foo')];
    const first = rawRowsSignature(rows);
    rows[0] = diffRow('context', 1, 1, 'completely different text');
    const second = rawRowsSignature(rows);
    expect(second).toBe(first); // proves the WeakMap cache was hit, not recomputed against the mutation
  });
});

function htmlBlock(html: string, start_line = 1, end_line = 1): RenderedBlock {
  return { type: 'html', html, start_line, end_line, units: [{ start_line, end_line }] };
}

function codeBlock(text: string, lang: string | null = null, start_line = 1, end_line = 2, first_line = 2): RenderedBlock {
  return { type: 'code', lang, text, start_line, end_line, first_line, units: [{ start_line: first_line, end_line }] };
}

function renderedRow(base: RenderedBlock | null, head: RenderedBlock | null, overrides: Partial<RenderedRow> = {}): RenderedRow {
  const status = base && head ? 'modified' : head ? 'added' : base ? 'removed' : 'unchanged';
  return { base, head, status, added: 0, removed: 0, ...overrides };
}

describe('renderedRowsSignature', () => {
  it('two DISTINCT arrays with identical content yield the same signature', () => {
    const a = [renderedRow(htmlBlock('<p>hi</p>'), htmlBlock('<p>hi</p>'))];
    const b = [renderedRow(htmlBlock('<p>hi</p>'), htmlBlock('<p>hi</p>'))];
    expect(renderedRowsSignature(a)).toBe(renderedRowsSignature(b));
  });

  it('a different html body yields a different signature', () => {
    const a = [renderedRow(htmlBlock('<p>hi</p>'), null)];
    const b = [renderedRow(htmlBlock('<p>bye</p>'), null)];
    expect(renderedRowsSignature(a)).not.toBe(renderedRowsSignature(b));
  });

  it('a different code text or lang yields a different signature', () => {
    const a = [renderedRow(codeBlock('const x = 1;', 'js'), null)];
    const byText = [renderedRow(codeBlock('const x = 2;', 'js'), null)];
    const byLang = [renderedRow(codeBlock('const x = 1;', 'ts'), null)];
    expect(renderedRowsSignature(a)).not.toBe(renderedRowsSignature(byText));
    expect(renderedRowsSignature(a)).not.toBe(renderedRowsSignature(byLang));
  });

  it('a different line range (start_line/end_line/first_line) yields a different signature', () => {
    const a = [renderedRow(htmlBlock('<p>hi</p>', 1, 1), null)];
    const b = [renderedRow(htmlBlock('<p>hi</p>', 2, 2), null)];
    const c = [renderedRow(codeBlock('x', 'js', 1, 3, 2), null)];
    const d = [renderedRow(codeBlock('x', 'js', 1, 3, 3), null)];
    expect(renderedRowsSignature(a)).not.toBe(renderedRowsSignature(b));
    expect(renderedRowsSignature(c)).not.toBe(renderedRowsSignature(d));
  });

  it('a different status/added/removed yields a different signature even with identical blocks', () => {
    const block = htmlBlock('<p>hi</p>');
    const a = [renderedRow(block, block, { status: 'modified', added: 1, removed: 0 })];
    const b = [renderedRow(block, block, { status: 'modified', added: 0, removed: 1 })];
    expect(renderedRowsSignature(a)).not.toBe(renderedRowsSignature(b));
  });

  it('a null block is distinct from a present one', () => {
    const withHead = [renderedRow(null, htmlBlock('<p>hi</p>'), { status: 'added' })];
    const withoutHead = [renderedRow(null, null, { status: 'unchanged' })];
    expect(renderedRowsSignature(withHead)).not.toBe(renderedRowsSignature(withoutHead));
  });

  // The whole point of excluding `units` from the hash (this module's own
  // top doc, and `renderedRowsSignature`'s): a mermaid block's own units
  // collapse from one per line to one for the whole block
  // (`collapseMermaidUnits`, `lib/renderedComments.ts`) without touching
  // anything else about the block — a signature computed before and after
  // that collapse (the RAW `/diffs` rows vs. `RenderedDiff.tsx`'s own
  // SELECTED/collapsed ones) must agree, or every already-expanded run in a
  // mermaid-containing file would read as freshly stale on every render.
  it('a `units`-only difference does NOT change the signature (mermaid-collapse invariance)', () => {
    const perLineUnits: RenderedBlock = {
      type: 'code',
      lang: 'mermaid',
      text: 'a\nb',
      start_line: 1,
      end_line: 4,
      first_line: 2,
      units: [
        { start_line: 2, end_line: 2 },
        { start_line: 3, end_line: 3 },
      ],
    };
    const collapsedUnit: RenderedBlock = { ...perLineUnits, units: [{ start_line: 1, end_line: 4 }] };
    const before = [renderedRow(null, perLineUnits, { status: 'added' })];
    const after = [renderedRow(null, collapsedUnit, { status: 'added' })];
    expect(renderedRowsSignature(before)).toBe(renderedRowsSignature(after));
  });

  it('memoizes per array identity — mutating the array in place afterward does not change the cached signature', () => {
    const rows = [renderedRow(htmlBlock('<p>hi</p>'), null)];
    const first = renderedRowsSignature(rows);
    rows[0] = renderedRow(htmlBlock('<p>totally different</p>'), null);
    const second = renderedRowsSignature(rows);
    expect(second).toBe(first); // proves the WeakMap cache was hit, not recomputed against the mutation
  });
});

// @vitest-environment happy-dom
//
// `AnnotationCard` (Issue #427, docs/design.md §29 "差分の上の annotation"): the band's level mark,
// title (the level's name without one) and source (`lines a–b`, `col n`), the plain message, the
// folded Details, the `role="note"` label and the Unified side mark. Raw `createRoot` setup as in
// `SuggestionCard.dom.test.ts`.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CheckAnnotation } from '../../api/types';
import { AnnotationCard } from './AnnotationCard';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE: CheckAnnotation = {
  check_run_id: 1,
  check_name: 'lint',
  path: 'a.go',
  start_line: 3,
  end_line: 3,
  start_column: null,
  end_column: null,
  level: 'warning',
  title: 'Unused',
  message: 'x is unused\n  indented',
  raw_details: null,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(annotation: CheckAnnotation, sideMark?: 'base' | 'head') {
  act(() => {
    root.render(createElement(AnnotationCard, { annotation, sideMark }));
  });
  return container.querySelector('[role="note"]') as HTMLElement;
}

describe('AnnotationCard', () => {
  it('draws the level mark, the title and the check name, with the message kept as plain text', () => {
    const card = render(BASE);
    expect(card.getAttribute('aria-label')).toBe('warning annotation from lint');
    expect(card.textContent).toContain('⚠');
    expect(card.textContent).toContain('Unused');
    expect(card.textContent).toContain('lint');
    expect(card.querySelector('pre')!.textContent).toBe('x is unused\n  indented');
  });

  it('uses the mark of each level', () => {
    expect(render({ ...BASE, level: 'failure' }).textContent).toContain('✕');
    expect(render({ ...BASE, level: 'notice' }).textContent).toContain('●');
  });

  it("names the level in the band when there is no title", () => {
    expect(render({ ...BASE, title: null, level: 'failure' }).textContent).toContain('Failure');
    expect(render({ ...BASE, title: null, level: 'warning' }).textContent).toContain('Warning');
    expect(render({ ...BASE, title: null, level: 'notice' }).textContent).toContain('Notice');
  });

  it('says lines a–b for a range and col n when there is a column', () => {
    const plain = render(BASE);
    expect(plain.textContent).not.toContain('lines');
    expect(plain.textContent).not.toContain('col');
    const card = render({ ...BASE, start_line: 3, end_line: 4, start_column: 2 });
    expect(card.textContent).toContain('lint · lines 3–4 · col 2');
  });

  it('folds raw_details under a Details summary and omits it without any', () => {
    expect(render(BASE).querySelector('details')).toBeNull();
    const card = render({ ...BASE, raw_details: 'stack trace' });
    const details = card.querySelector('details')!;
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')!.textContent).toBe('Details');
    expect(details.querySelector('pre')!.textContent).toBe('stack trace');
  });

  it('shows the Unified side mark only when given', () => {
    expect(render(BASE).textContent).not.toContain('head');
    expect(render(BASE, 'head').textContent).toContain('head');
  });
});

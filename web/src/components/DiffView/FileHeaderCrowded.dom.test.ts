// @vitest-environment happy-dom
//
// A crowded file header (Issue #1693, docs/design.md §13 「ファイルヘッダの場所が足りないとき」): what is only read sits in boxes that
// hide what does not fit, so no control may be inside one. happy-dom has no layout; only the structure is checked.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { FileEntry } from '../../api/types';
import markStyles from './AnnotationMark.module.css';
import { SearchProvider } from '../Search/SearchContext';
import { FileHeader } from './FileHeader';
import styles from './FileHeader.module.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENTRY: FileEntry = {
  path: 'docs/design.md',
  kind: { type: 'modified' },
  added: 5,
  removed: 3,
  whitespace: 2,
  viewed: true,
  collapsed: false,
  changed_since_viewed: true,
  since_viewed: true,
  generated: true,
  viewed_pattern: false,
  auto_viewed: true,
  too_large: false,
  decls: [{ key: 'a', kind: 'func', name: 'a', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: false }],
};

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const noop = () => undefined;
  const props = {
    entry: ENTRY,
    expanded: true,
    flash: false,
    current: false,
    stuck: false,
    atEnd: false,
    onToggleExpand: noop,
    onSelectFile: noop,
    onToggleViewed: noop,
    parseError: true,
    stickyUnit: null,
    stickyUnitSinceViewedActive: false,
    fileSinceViewedActive: true,
    onToggleStickyDeclViewed: noop,
    foldAllMode: 'collapse',
    onFoldAll: noop,
    onFoldSticky: noop,
    onCommentOnFile: noop,
    isMarkdown: true,
    renderedMode: false,
    onSetRenderedMode: noop,
    isSvg: false,
    svgRendered: false,
    onSetSvgRendered: noop,
    hasStories: true,
    storiesOn: false,
    onToggleStories: noop,
    threadCount: 2,
    pendingCount: 1,
    annotations: [{ level: 'failure' }],
    hideComments: false,
    matchCount: 4,
  };
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient({ defaultOptions: { queries: { enabled: false } } }) },
        createElement(SearchProvider, { sessionId: 1 } as never, createElement(FileHeader, props as never)),
      ),
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('FileHeader in a crowded row (#1693)', () => {
  it('has no control inside a box that hides', () => {
    const folds = container.querySelectorAll(`.${styles.fold}`);
    expect(folds).toHaveLength(4);
    for (const fold of folds) expect(fold.querySelector('button, input, label, a, [tabindex]')).toBeNull();
    // Expand, fold all, `from viewed`, comment, raw / rendered, Stories and Viewed are all there.
    expect(container.querySelectorAll('button')).toHaveLength(6);
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
  });

  it('has each item that is only read inside a box', () => {
    const inFold = (el: Element | null | undefined) => el?.closest(`.${styles.fold}`) != null;
    for (const name of [styles.declProgress, styles.added, styles.removed, styles.indentOnly, styles.searchMatchBadge, styles.changedBadge, styles.parseErrorNotice, styles.commentCount, markStyles.mark]) {
      expect(inFold(container.querySelector(`[class~="${name!.split(' ')[0]}"]`)), name).toBe(true);
    }
    const badges = [...container.querySelectorAll('[data-look]')];
    expect(badges.map((b) => b.textContent)).toEqual(['generated', 'auto']);
    for (const badge of badges) expect(inFold(badge)).toBe(true);
  });

  it('keeps `+N` and `-N` together in one item', () => {
    const item = container.querySelector(`.${styles.counts} > :first-child`)!;
    expect(item.textContent).toBe('+5-3');
    expect(item.parentElement!.parentElement!.className).toContain(styles.fold);
  });
});

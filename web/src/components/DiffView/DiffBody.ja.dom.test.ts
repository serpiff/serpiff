// @vitest-environment happy-dom
//
// The diff body in Japanese (Issue #854, docs/design.md §44 "差分の画面の文言"): the file header, the
// declaration controls, the annotation mark, the image diff, the gap row, a file too large to show, the
// full-file pane and the mermaid notice read the dictionary's `ja` side. One or two checks per part: the
// English side is in each part's own test.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_SEARCH, EMPTY_SEARCH_NAV, THREAD } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { FileEntry } from '../../api/types';
import type { DeclEntry, FileDiff, RenderedBlock, RenderedRow } from '../../api/types';
import { translator } from '../../i18n';
import { annotationBreakdown } from '../../lib/checks';
import { draftDiffHiddenHint, draftLineFoldedHint, draftLineGoneHint } from '../../lib/draftHints';
import { stageFailureNote } from '../../lib/imageStage';
import { brokenImageInfo } from '../../lib/markdownUrls';
import { useAppStore } from '../../store';
import { DeclStatusBadge } from '../DeclStatusBadge/DeclStatusBadge';
import { DiffSourceProvider } from '../DiffSourceProvider/DiffSourceProvider';
import { FullFilePane } from '../FullFilePane/FullFilePane';
import { MermaidDiagram } from '../Mermaid/MermaidDiagram';
import { SearchCurrentNavContext, SearchResultsContext } from '../Search/searchContextValue';
import { SearchProvider } from '../Search/SearchContext';
import { AnnotationMark } from './AnnotationMark';
import { DeclControls } from './DeclControls';
import { FileDiffSection } from './FileDiffSection';
import { FileHeader } from './FileHeader';
import { ImageDiff } from './ImageDiff';
import { RenderedDiff } from './RenderedDiff';
import { FoldedRow, GapRow, SinceViewedHeaderRow } from './SplitDiff';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: async () => ({}),
}));
vi.mock('../../lib/useJumpTo', () => ({
  useJumpTo: () => ({ jumpTo: vi.fn(), reveal: vi.fn(), historyBack: () => false, historyForward: () => false }),
}));
vi.mock('../../lib/mermaid', () => ({
  peekMermaidDiagram: () => null,
  evictMermaidDiagram: () => undefined,
  renderMermaidDiagram: () => Promise.reject(new Error('Parse error on line 2\nsecond line')),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 600 });
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });

const ja = translator('ja');

function entry(over: Partial<FileEntry> = {}): FileEntry {
  return {
    path: 'src/a.ts',
    kind: { type: 'modified' },
    added: 5,
    removed: 3,
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    generated: false,
    viewed_pattern: false,
    auto_viewed: false,
    too_large: false,
    ...over,
  };
}

const para = (html: string, line: number): RenderedBlock => ({
  type: 'html',
  html: `<p data-sourcepos="${line}:1-${line}:9">${html}</p>`,
  start_line: line,
  end_line: line,
  units: [{ start_line: line, end_line: line }],
});
const RENDERED: RenderedRow[] = [
  { base: para('same', 1), head: para('same', 1), status: 'unchanged', added: 0, removed: 0 },
  { base: para('old words', 2), head: para('new text', 2), status: 'modified', added: 1, removed: 1 },
];
const renderedDiff = (decl: Partial<DeclEntry>) => ({
  rows: [
    { kind: 'context', left: { number: 1, text: 'same' }, right: { number: 1, text: 'same' } },
    { kind: 'modified', left: { number: 2, text: 'old words' }, right: { number: 2, text: 'new text' } },
  ],
  added: 1,
  removed: 1,
  binary: false,
  decls: [
    {
      key: 'section:1:a', kind: 'section', name: 'A', status: 'modified', segments: [{ start: 0, end: 2 }],
      viewed: false, collapsed: true, changed_since_viewed: false, since_viewed: false, name_span: null,
      ...decl,
    },
  ],
}) as unknown as FileDiff;
let servedDiff: FileDiff;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
};
const text = () => container.textContent ?? '';
const attrs = (attr: string) => [...container.querySelectorAll(`[${attr}]`)].map((e) => e.getAttribute(attr));

async function render(node: ReturnType<typeof createElement>) {
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(DiffSourceProvider, { readOnly: false, commit: null } as never, node)));
  });
  await settle();
}

beforeEach(() => {
  apiGet.mockReset();
  apiGet.mockImplementation(async (url) => {
    if (url.includes('/source')) return { unavailable: 'binary', text: '' };
    if (url === '/api/sessions/1/diff/notes.md') return servedDiff;
    throw new Error(`unexpected ${url}`);
  });
  servedDiff = renderedDiff({});
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.lspStatus(1), { enabled: false, languages: {} });
  qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [] });
  qc.setQueryData(keys.suggestions(1), { suggestions: [] });
  useAppStore.setState({ language: 'ja', selectedSessionId: 1, hideViewed: false, forceShown: {}, commentDraft: null });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en' });
});

describe('FileHeader in Japanese', () => {
  const props = (e: FileEntry, over: Record<string, unknown> = {}) => ({
    entry: e,
    expanded: true,
    flash: false,
    current: false,
    stuck: false,
    atEnd: false,
    onToggleExpand: () => undefined,
    onSelectFile: () => undefined,
    onToggleViewed: () => undefined,
    parseError: false,
    stickyUnit: null,
    stickyUnitSinceViewedActive: false,
    onToggleStickyDeclViewed: () => undefined,
    onFoldSticky: () => undefined,
    isMarkdown: true,
    renderedMode: true,
    onSetRenderedMode: () => undefined,
    isSvg: false,
    svgRendered: false,
    onSetSvgRendered: () => undefined,
    hasStories: true,
    storiesOn: false,
    onToggleStories: () => undefined,
    onCommentOnFile: () => undefined,
    threadCount: 2,
    pendingCount: 1,
    annotations: [],
    hideComments: false,
    matchCount: 3,
    ...over,
  });
  const header = (e: FileEntry, over: Record<string, unknown> = {}) =>
    render(createElement(SearchProvider, { sessionId: 1 } as never, createElement(FileHeader, props(e, over) as never)));

  it('words the badges, counts and buttons', async () => {
    await header(entry({ generated: true, auto_viewed: true, changed_since_viewed: true, whitespace: 4 }));
    expect(text()).toContain('生成');
    expect(text()).toContain('自動');
    expect(text()).toContain('変更あり');
    expect(text()).toContain('インデントのみ4行');
    expect(text()).toContain('一致3件');
    expect(text()).toContain('Stories');
    expect(text()).toContain('Viewed');
    expect(attrs('title')).toEqual(
      expect.arrayContaining([
        '畳む',
        '生成ファイル',
        'Viewedにしてから変更されました',
        'このファイルのスレッド2件 · 自分の保留中のコメント1件',
        'このファイルにコメント',
        'RenderedのMarkdown差分（クリックで行の差分を表示）',
        'このファイルのストーリーをbaseとheadで比べて表示',
        '自動でViewedになりました（生成ファイル）',
      ]),
    );
    expect(attrs('aria-label')).toEqual(expect.arrayContaining(['ファイルを畳む', 'RenderedのMarkdown差分']));
  });

  it('words the declaration progress and the parse error', async () => {
    const decls = [{ key: 'a', kind: 'func', name: 'a', status: 'modified', viewed: true, changed_since_viewed: false, collapsed: false }];
    await header(entry({ decls: decls as never }), { parseError: true });
    expect(text()).toContain('宣言1/1');
    expect(text()).toContain('宣言を表示できません（解析エラー）');
  });
});

describe('declaration controls in Japanese', () => {
  it('words the since-viewed pill, the changed mark and the checkbox', async () => {
    await render(
      createElement(DeclControls, { status: 'modified', changed: true, viewed: false, onToggleViewed: () => undefined, sinceViewed: { vsBase: false, onToggle: () => undefined } }),
    );
    expect(text()).toContain('Viewedから');
    expect(attrs('title')).toEqual(
      expect.arrayContaining(['変更', 'Viewedにしてから変更されました', '前回Viewed以降の変更を表示しています（クリックでbaseとの差分全体を表示）']),
    );
    expect(attrs('aria-label')).toEqual(['Viewed']);
  });

  it('words the status of a declaration', async () => {
    await render(createElement(DeclStatusBadge, { status: 'deleted' }));
    expect(attrs('title')).toEqual(['削除']);
  });
});

describe('annotation mark in Japanese', () => {
  it('spells the breakdown out', async () => {
    await render(createElement(AnnotationMark, { annotations: [{ level: 'failure' }, { level: 'warning' }, { level: 'warning' }] }));
    expect(attrs('aria-label')).toEqual(['失敗1件、警告2件']);
    expect(annotationBreakdown({ failure: 0, warning: 0, notice: 1 }, ja)).toBe('通知1件');
  });
});

describe('image diff in Japanese', () => {
  const image = { base_bytes: 100, head_bytes: 200, too_large: false, lfs: false };

  it('words the modes and the Before / After captions', async () => {
    await render(createElement(ImageDiff, { sessionId: 1, basePath: 'a.png', headPath: 'a.png', image, headSha: 'h', retryToken: 0 }));
    expect(attrs('aria-label')).toEqual(['画像差分の表示方法']);
    expect(text()).toContain('Onion skin');
    expect(text()).toContain('変更前');
    expect(text()).toContain('変更後');
  });

  it('words an added image and the note when a side fails to load', async () => {
    await render(createElement(ImageDiff, { sessionId: 1, basePath: null, headPath: 'a.png', image: { ...image, base_bytes: null }, headSha: 'h', retryToken: 0 }));
    expect(attrs('alt')).toEqual(['追加された画像']);
    expect(stageFailureNote(true, true, ja)).toBe('変更前と変更後の両方を読み込めませんでした');
    expect(stageFailureNote(false, true, ja)).toBe('変更後を読み込めませんでした');
  });
});

describe('gap row in Japanese', () => {
  it('words the buttons and the hidden count', async () => {
    await render(
      createElement(GapRow, { gap: { start: 0, end: 12 }, anchorCount: 2, columns: '1fr', style: {}, onExpand: () => undefined, matchCount: 4 }),
    );
    expect(text()).toContain('12行を畳んでいます（宣言2件）');
    expect(text()).toContain('一致4件');
    expect(text()).toContain('すべて展開');
    expect(attrs('aria-label')).toEqual(['上の行を展開', '下の行を展開']);
  });
});

describe('file too large in Japanese', () => {
  it('words the status line and the button', async () => {
    const scrollElRef = createRef<HTMLDivElement>();
    const contentRef = createRef<HTMLDivElement>();
    await render(
      createElement(
        SearchResultsContext.Provider,
        { value: EMPTY_SEARCH },
        createElement(
          SearchCurrentNavContext.Provider,
          { value: EMPTY_SEARCH_NAV },
          createElement('div', { ref: scrollElRef }, createElement('div', { ref: contentRef }, createElement(FileDiffSection, {
            sessionId: 1,
            entry: entry({ too_large: true }),
            scrollElRef,
            contentRef,
            isPullRequest: true,
            commentsHeld: false,
            questionsAllowed: false,
            sessionHeadSha: 'h',
            repo: null,
            baseSha: 'm',
          }))),
        ),
      ),
    );
    expect(text()).toContain('ファイルが大きすぎて表示できません');
    expect(text()).toContain('それでも差分を表示');
  });

  it('words the heading of the threads outside the diff', async () => {
    qc.setQueryData(keys.threads(1), { head_sha: 'h', threads: [{ ...THREAD, path: 'src/a.ts' }] });
    const scrollElRef = createRef<HTMLDivElement>();
    const contentRef = createRef<HTMLDivElement>();
    await render(
      createElement(
        SearchResultsContext.Provider,
        { value: EMPTY_SEARCH },
        createElement(
          SearchCurrentNavContext.Provider,
          { value: EMPTY_SEARCH_NAV },
          createElement('div', { ref: scrollElRef }, createElement('div', { ref: contentRef }, createElement(FileDiffSection, {
            sessionId: 1,
            entry: entry({ too_large: true }),
            scrollElRef,
            contentRef,
            isPullRequest: true,
            commentsHeld: false,
            questionsAllowed: false,
            sessionHeadSha: 'h',
            repo: null,
            baseSha: 'm',
          }))),
        ),
      ),
    );
    expect(text()).toContain('差分の外・1');
    expect(text()).toContain('差分は表示されていません');
  });

  it('words the draft hints', () => {
    expect(draftLineGoneHint(ja)).toBe('この行はもう差分にありません。テキストをコピーして、行を選び直してください');
    expect(draftLineFoldedHint(true, 20, ja)).toBe('Renderedでは表示されていません（コメントはL20に付きます）');
    expect(draftDiffHiddenHint(ja)).toContain('それでも差分を表示');
  });
});

describe('full-file pane in Japanese', () => {
  it('words the header and the status of a binary file', async () => {
    const target = { path: 'a.bin', line: 1, start: 1, end: 1, nonce: 1 };
    await render(createElement(FullFilePane, { sessionId: 1, target: target as never, width: 600, covered: false, onClose: () => undefined }));
    expect(text()).toContain('バイナリファイル');
    expect(attrs('aria-label')).toEqual(['全文', '戻る', '進む', '全文を閉じる']);
  });
});

describe('mermaid notice in Japanese', () => {
  it('puts the first line of the error after the Japanese lead', async () => {
    await render(createElement(MermaidDiagram, { text: 'graph TD\n  A-->', theme: 'light', fallback: null }));
    expect(text()).toBe('Mermaidの図を描けませんでした（Parse error on line 2）');
  });
});

describe('broken image placeholder in Japanese', () => {
  it('words the reasons', () => {
    expect(brokenImageInfo('', null, 'outside', ja).label).toBe('リポジトリの外にあります');
    expect(brokenImageInfo('logo', 'a/logo.png', 'not_found', ja).title).toBe('a/logo.png — このコミットに見つかりません');
    expect(brokenImageInfo('', 'dir', 'invalid', ja).label).toBe('画像のパスではありません');
  });
});

describe('rendered diff in Japanese', () => {
  async function mountRendered() {
    qc.setQueryData(keys.renderedDiff(1, 'notes.md'), { rows: RENDERED });
    useAppStore.setState({ diffLayout: 'split', declFolds: new Map() });
    const scroll = createRef<HTMLDivElement>();
    await render(
      createElement(
        SearchProvider,
        { sessionId: 1 } as never,
        createElement('div', { ref: scroll }, createElement(RenderedDiff, {
          sessionId: 1,
          path: 'notes.md',
          enabled: true,
          isPullRequest: false,
          commentsHeld: false,
          sessionHeadSha: 'h',
          repo: null,
          baseSha: 'm',
          onToggleDeclViewed: () => undefined,
          onStickyUnitChange: () => undefined,
          headerHeight: 0,
          scrollElRef: scroll,
        } as never)),
      ),
    );
  }

  it('words the folded section row', async () => {
    await mountRendered();
    expect(text()).toContain('same · 2ブロック');
  });

  it('words the run of unchanged blocks', async () => {
    servedDiff = renderedDiff({ kind: 'header', key: 'header', name: '', collapsed: false });
    await mountRendered();
    expect(text()).toContain('変更の無いブロック1件');
  });
});

describe('folded row in Japanese', () => {
  it('words the hidden lines and the expand button', async () => {
    const decl = { key: 'func:a', kind: 'func', name: 'a', status: 'unchanged', segments: [], viewed: false, collapsed: false, changed_since_viewed: false } as unknown as DeclEntry;
    await render(
      createElement(FoldedRow, { entry: decl, path: 'a.ts', hiddenLines: 7, columns: '1fr', style: {}, onToggle: () => undefined, onToggleViewed: () => undefined, matchCount: 2 } as never),
    );
    expect(text()).toContain('7行を畳んでいます');
    expect(text()).toContain('一致2件');
    expect(attrs('aria-label')).toContain('宣言を展開');
    expect(attrs('title')).toContain('展開する');
  });
});

describe('since-viewed heading base-changed note in Japanese', () => {
  const heading = (baseChangedLines: number) =>
    render(
      createElement(SinceViewedHeaderRow, {
        item: { type: 'since-viewed-header', path: 'a.ts', key: 'func:a', baseCommentCount: 0, baseChangedLines },
        entry: undefined,
        path: 'a.ts',
        columns: '1fr',
        style: {},
        onToggleFold: () => undefined,
        onToggleDeclViewed: () => undefined,
        sinceViewedToggle: { vsBase: false, onToggle: () => undefined },
        unitAnchorRowIndex: 0,
      } as never),
    );

  it('shows the count of lines changed on base when it is 1 or more', async () => {
    await heading(3);
    expect(text()).toContain('base側で変わった3行');
  });

  it('shows nothing when it is 0', async () => {
    await heading(0);
    expect(text()).not.toContain('base側で変わった');
  });
});

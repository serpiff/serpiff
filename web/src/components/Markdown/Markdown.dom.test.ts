// @vitest-environment happy-dom
//
// DOM-dependent regression tests for `Markdown`'s `HtmlSegment` (review c9,
// #158, docs/design.md §7 "テーマ" → "Markdown の `<picture><source
// media>`"): renders the REAL component through `react-dom/client`
// (`Markdown.tsx`'s own doc already covers `pinColorSchemeMedia`/
// `useHtmlSearchHighlights` as isolated units — `colorSchemeMedia.dom.test.ts`
// and this repo's own vitest suite otherwise has no component-render
// precedent to follow, so this uses `react-dom/client`'s `createRoot`
// directly rather than pulling in a new testing-library dependency just
// for these few cases) to pin down the actual end-to-end behavior review
// c1/c2/c3 fixed: a theme change swaps `<source media>` AND keeps a live
// search highlight `Range` pointing at connected DOM, not nodes
// `dangerouslySetInnerHTML` already discarded. The last `describe` pins
// Issue #661 (docs/design.md §19 "語単位の差分" "WebKit の匿名ブロック"):
// `HtmlSegment` wraps the text directly inside a block-parent element in a
// `<span>`, and search offsets still resolve against it.
//
// This file is named `.dom.test.ts`, not `.tsx` — `web/vite.config.ts`'s
// `test.include` only matches `*.test.ts` — so every element is built via
// `React.createElement`, not JSX.
//
// happy-dom doesn't implement the CSS Custom Highlight API
// (`CSS.highlights`/the global `Highlight` constructor) at all — verified
// directly against this repo's installed happy-dom version. This installs
// a minimal polyfill (a `Set`-backed `Highlight`, a `Map`-backed
// `CSS.highlights`) via plain top-level statements, THEN reaches every
// module that transitively touches `searchHighlightRegistry.ts` — whose
// own `HIGHLIGHT_API_SUPPORTED` is a MODULE-LOAD-TIME `const` — through a
// top-level `await import(...)` instead of a static `import`: a dynamic
// `import()` only starts loading that module graph when it's actually
// called, well after the synchronous polyfill statements above it have
// already run, unlike a static `import` (hoisted by the ES module spec
// itself to run before ANY of this file's own top-level code, polyfill
// included — an earlier version of this file tried `vi.hoisted()` for
// this and it did NOT reorder things far enough: `vi.hoisted`'s hoisting
// is specifically for `vi.mock(...)` factories, not a general "run before
// every import" guarantee). Vitest runs each test file in its own worker
// (`isolate` defaults to `true`), so this globalThis rewrite never
// reaches another file.
//
// happy-dom's global `CSS` is a GETTER that builds a fresh object on
// every access (`globalThis.CSS !== globalThis.CSS`, verified directly) —
// so merely assigning `CSS.highlights = new Map()` sets a property on
// one throwaway instance that no other module's own later `CSS.highlights`
// read would ever see. `Object.defineProperty` replaces the `CSS` BINDING
// itself with one fixed object (copying happy-dom's own `CSS.*` unit
// helpers onto it first, in case anything else still wants them), so
// every reader — this file and `searchHighlightRegistry.ts` alike — sees
// the SAME `highlights` `Map`.

import { afterEach, describe, expect, it } from 'vitest';

import type { RenderedMarkdown } from '../../api/types';
import { compileSearch, defaultExtractHtmlText, searchCommentSegments, type LineSearchMatches } from '../../lib/search';

class TestHighlight extends Set<Range> {}
(globalThis as unknown as { Highlight: unknown }).Highlight = TestHighlight;
const fixedCss = Object.assign({}, CSS, { highlights: new Map<string, Set<Range>>() });
Object.defineProperty(globalThis, 'CSS', { value: fixedCss, configurable: true, writable: true });
// Tells `react-dom`'s `act()` this environment is a deliberate test harness
// (React's own documented flag for exactly this "raw `createRoot`, no
// testing-library wrapper" setup) — silences its "not configured to
// support act(...)" warning rather than actually indicating any problem.
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import('react');
const { createRoot } = await import('react-dom/client');
type Root = import('react-dom/client').Root;
const { HIGHLIGHT_API_SUPPORTED, SEARCH_CURRENT_HIGHLIGHT_NAME, SEARCH_MATCH_HIGHLIGHT_NAME } = await import(
  '../DiffView/searchHighlightRegistry'
);
const { Markdown } = await import('./Markdown');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  container = null;
  root = null;
  // Review d2: `CSS.highlights` is module/document-global
  // (`searchHighlightRegistry.ts`'s own doc) — clear this file's own
  // entries after every test so a later test here never sees stale
  // ranges from an earlier one.
  CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT_NAME)?.clear();
  CSS.highlights.get(SEARCH_CURRENT_HIGHLIGHT_NAME)?.clear();
});

function mount(rendered: RenderedMarkdown, theme: 'light' | 'dark', searchMatchesBySegment?: Map<number, LineSearchMatches>) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(createElement(Markdown, { rendered, theme, searchMatchesBySegment }));
  });
  return container;
}

/** The `alpha` matches of `rendered`, made the way the app does (the text
 * space of `searchCommentSegments`), keyed by segment index. */
function alphaMatches(rendered: RenderedMarkdown): Map<number, LineSearchMatches> {
  const compiled = compileSearch({ query: 'alpha', regex: false, caseSensitive: true });
  if (compiled.type !== 'ok') throw new Error('compile failed');
  const out = new Map<number, LineSearchMatches>();
  for (const m of searchCommentSegments(rendered.segments, compiled, defaultExtractHtmlText)) {
    const list = out.get(m.segment) ?? [];
    list.push({ start: m.start, end: m.end, current: false });
    out.set(m.segment, list);
  }
  return out;
}

describe('Markdown (DOM regression, review c9)', () => {
  it('the happy-dom polyfill above actually took (sanity check, not itself the regression test)', () => {
    expect(HIGHLIGHT_API_SUPPORTED).toBe(true);
  });

  it('rewrites <source media> to the given theme and swaps the DOM subtree on a theme change', () => {
    const rendered: RenderedMarkdown = {
      segments: [
        {
          type: 'html',
          html: '<picture><source media="(prefers-color-scheme: dark)" srcset="dark.png"><img src="light.png" alt="logo"></picture>',
        },
      ],
    };

    const el = mount(rendered, 'light');
    const sourceBefore = el.querySelector('source');
    expect(sourceBefore?.getAttribute('media')).toBe('not all');

    act(() => {
      root!.render(createElement(Markdown, { rendered, theme: 'dark' }));
    });
    const sourceAfter = el.querySelector('source');
    expect(sourceAfter?.getAttribute('media')).toBe('all');
    // `dangerouslySetInnerHTML` replaces the whole subtree on a theme
    // flip (review c1/c2 — it's a fresh element, not the same one mutated
    // in place), which is exactly what made the stale `data-unit-index`/
    // tint classes (`RenderedDiff.tsx`'s `measure`) and stale search
    // `Range`s (`useHtmlSearchHighlights`) possible before those fixes.
    expect(sourceAfter).not.toBe(sourceBefore);
  });

  it('drops the image marked for the other theme and swaps it on a theme change (#188)', () => {
    const rendered: RenderedMarkdown = {
      segments: [
        { type: 'html', html: '<p><img src="d.png#gh-dark-mode-only"><img src="l.png#gh-light-mode-only"></p>' },
      ],
    };
    const el = mount(rendered, 'light');
    expect(Array.from(el.querySelectorAll('img')).map((i) => i.getAttribute('src'))).toEqual(['l.png#gh-light-mode-only']);
    act(() => {
      root!.render(createElement(Markdown, { rendered, theme: 'dark' }));
    });
    expect(Array.from(el.querySelectorAll('img')).map((i) => i.getAttribute('src'))).toEqual(['d.png#gh-dark-mode-only']);
  });

  it('re-resolves a live search highlight Range against the fresh DOM after a theme change (review c2)', () => {
    const rendered: RenderedMarkdown = {
      segments: [
        {
          type: 'html',
          html: '<p><picture><source media="(prefers-color-scheme: dark)" srcset="dark.png"></picture>hello world</p>',
        },
      ],
    };
    // "hello world" starts right after the (childless, non-text) <picture>
    // block — offsets 0..5 select "hello".
    const matches: LineSearchMatches = [{ start: 0, end: 5, current: false }];
    const bySegment = new Map<number, LineSearchMatches>([[0, matches]]);

    mount(rendered, 'light', bySegment);
    const rangesBefore = [...CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT_NAME)!];
    expect(rangesBefore).toHaveLength(1);
    expect(rangesBefore[0]!.toString()).toBe('hello');
    expect(rangesBefore[0]!.startContainer.isConnected).toBe(true);

    act(() => {
      root!.render(createElement(Markdown, { rendered, theme: 'dark', searchMatchesBySegment: bySegment }));
    });

    // The OLD range's own text node was discarded by `dangerouslySetInnerHTML`
    // when the theme flip rewrote `<source media>` — without review c2's
    // `html` dependency, `useHtmlSearchHighlights`' effect would never
    // have re-run (`matches` itself didn't change), leaving exactly this
    // disconnected `Range` still registered.
    expect(rangesBefore[0]!.startContainer.isConnected).toBe(false);

    const rangesAfter = [...CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT_NAME)!];
    expect(rangesAfter).toHaveLength(1);
    expect(rangesAfter[0]!.toString()).toBe('hello');
    expect(rangesAfter[0]!.startContainer.isConnected).toBe(true);
  });
});

describe('Markdown wraps block-parent text (Issue #661)', () => {
  it('wraps the text directly inside a list item that has a nested list in a <span> (Issue #661, WebKit anonymous block)', () => {
    const rendered: RenderedMarkdown = {
      segments: [{ type: 'html', html: '<ul><li>alpha<ul><li>beta</li></ul></li></ul>' }],
    };
    const el = mount(rendered, 'light');
    const outer = el.querySelector('li')!;
    const span = outer.firstElementChild!;
    expect(span.tagName).toBe('SPAN');
    expect(span.textContent).toBe('alpha');
    // The inner item has no block child, so its text stays bare.
    expect(el.querySelector('li li')!.firstElementChild).toBeNull();
  });

  it('builds search match Ranges over and after the wrapped text (Issue #661)', () => {
    // The shape comrak emits: newlines between the tags. The outer item's
    // "x alpha\n" is wrapped; the second match is in the nested item.
    const rendered: RenderedMarkdown = {
      segments: [{ type: 'html', html: '<ul>\n<li>x alpha\n<ul>\n<li>alpha</li>\n</ul>\n</li>\n</ul>\n' }],
    };
    const bySegment = alphaMatches(rendered);
    expect(bySegment.get(0)).toHaveLength(2);
    const el = mount(rendered, 'light', bySegment);
    const ranges = [...CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT_NAME)!];
    expect(ranges).toHaveLength(2);
    expect(ranges.map((r) => r.toString())).toEqual(['alpha', 'alpha']);
    // Starts partway into the wrapped text.
    expect(ranges[0]!.startContainer.parentElement).toBe(el.querySelector('li > span'));
    expect(ranges[0]!.startOffset).toBe(2);
    // Lies after the wrapped text, in the nested item.
    expect(ranges[1]!.startContainer.parentElement).toBe(el.querySelector('li li'));
  });

  it('keeps the Range on the wrapped text of the fresh DOM after a theme change (Issue #661)', () => {
    const rendered: RenderedMarkdown = {
      segments: [
        {
          type: 'html',
          html:
            '<ul><li>alpha<picture><source media="(prefers-color-scheme: dark)" srcset="dark.png"><img src="light.png" alt="x"></picture><ul><li>beta</li></ul></li></ul>',
        },
      ],
    };
    const bySegment = alphaMatches(rendered);
    mount(rendered, 'light', bySegment);
    const before = [...CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT_NAME)!];
    expect(before).toHaveLength(1);
    act(() => {
      root!.render(createElement(Markdown, { rendered, theme: 'dark', searchMatchesBySegment: bySegment }));
    });
    expect(before[0]!.startContainer.isConnected).toBe(false);
    const after = [...CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT_NAME)!];
    expect(after).toHaveLength(1);
    expect(after[0]!.toString()).toBe('alpha');
    expect(after[0]!.startContainer.isConnected).toBe(true);
    expect(after[0]!.startContainer.parentElement!.tagName).toBe('SPAN');
  });
});

describe('Markdown copyCodeBlocks (Issue #1159, docs/design.md §47)', () => {
  const html = '<p>x</p><pre><code>a\nb\n</code></pre><ul><li><pre><code>c\n</code></pre></li></ul>';
  const rendered: RenderedMarkdown = { segments: [{ type: 'html', html }] };

  function mountCopy(r: RenderedMarkdown, copyCodeBlocks: boolean) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(createElement(Markdown, { rendered: r, theme: 'light', copyCodeBlocks }));
    });
    return container;
  }

  function stubClipboard() {
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: (s: string) => (written.push(s), Promise.resolve()) },
      configurable: true,
    });
    return written;
  }

  it('puts one button on each pre, only when opted in', () => {
    expect(mountCopy(rendered, true).querySelectorAll('button')).toHaveLength(2);
    act(() => root!.unmount());
    container!.remove();
    expect(mountCopy(rendered, false).querySelectorAll('button')).toHaveLength(0);
  });

  it('copies the code text without the trailing newline', async () => {
    const written = stubClipboard();
    const el = mountCopy(rendered, true);
    const buttons = el.querySelectorAll('button');
    await act(async () => {
      buttons[0]!.click();
    });
    await act(async () => {
      buttons[1]!.click();
    });
    expect(written).toEqual(['a\nb', 'c']);
  });

  it('puts the button outside the pre, and copies a pre without code, and toasts', async () => {
    const written = stubClipboard();
    const { useAppStore } = await import('../../store');
    useAppStore.setState({ toasts: [] });
    const el = mountCopy({ segments: [{ type: 'html', html: '<pre>plain\nx\n</pre>' }] }, true);
    const btn = el.querySelector('button')!;
    expect(el.querySelector('pre')!.contains(btn)).toBe(false);
    expect(btn.parentElement!.contains(el.querySelector('pre'))).toBe(true);
    await act(async () => {
      btn.click();
    });
    expect(written).toEqual(['plain\nx']);
    expect(useAppStore.getState().toasts.map((t) => t.text)).toContain('Copied the code');
  });

  it('toasts in the danger tone when the clipboard write is rejected', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: () => Promise.reject(new Error('denied')) },
      configurable: true,
    });
    const { useAppStore } = await import('../../store');
    useAppStore.setState({ toasts: [] });
    const el = mountCopy(rendered, true);
    await act(async () => {
      el.querySelector('button')!.click();
    });
    const toasts = useAppStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.tone).toBe('danger');
    expect(toasts[0]!.text).toContain('denied');
  });

  it('puts one button on a pre nested in another pre', () => {
    const el = mountCopy({ segments: [{ type: 'html', html: '<pre><pre>x</pre></pre>' }] }, true);
    expect(el.querySelectorAll('button')).toHaveLength(1);
  });

  it('puts the buttons back, not twice, when the html is redrawn', () => {
    const el = mountCopy(rendered, true);
    const next: RenderedMarkdown = { segments: [{ type: 'html', html: '<pre><code>z\n</code></pre>' }] };
    act(() => {
      root!.render(createElement(Markdown, { rendered: next, theme: 'light', copyCodeBlocks: true }));
    });
    expect(el.querySelectorAll('button')).toHaveLength(1);
    expect(el.querySelectorAll('pre')).toHaveLength(1);
    act(() => {
      root!.render(createElement(Markdown, { rendered: next, theme: 'dark', copyCodeBlocks: true }));
    });
    expect(el.querySelectorAll('button')).toHaveLength(1);
  });
});

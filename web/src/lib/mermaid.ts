// Lazy-loaded mermaid rendering (M4 "Markdown", #128, docs/design.md §19
// "mermaid" — d2/d3/d4). `mermaid` itself is a large library (a parser plus
// several diagram renderers) that most files/threads never touch, so it's
// never a static import — `loadMermaidApi` below only ever runs
// `import('mermaid')` the first time a mermaid block is actually rendered
// (d3), and Vite/rust-embed then serve the resulting chunk(s) like any
// other build asset — `crates/server/src/static_files.rs` embeds the whole
// `web/dist` folder via `rust-embed`'s own glob, not a fixed file list, so
// a lazily-loaded chunk needs no server change to be reachable.
//
// `mermaid.render` mutates shared/global parser state while it runs and
// `mermaid.initialize` is itself global (not scoped to one render), so
// EVERY render in the whole app (a rendered diff's base/head panes, a
// thread body, a hover doc, ... all potentially at once) is serialized
// through one promise queue (`enqueue`) here, calling `initialize` with the
// theme THIS render needs immediately before `render` itself, rather than
// trusting some earlier call's `initialize` to still match.

import type { Mermaid } from 'mermaid';
import type { Theme } from './highlighter';

let mermaidPromise: Promise<Mermaid> | null = null;

function loadMermaidApi(): Promise<Mermaid> {
  if (!mermaidPromise) {
    // A rejected `import()` (a network blip loading the chunk, e.g.) must
    // not wedge every FUTURE mermaid render behind that one failure
    // forever — reset to `null` so the NEXT call tries the dynamic import
    // again instead of reusing (and re-rejecting from) this same settled
    // promise.
    mermaidPromise = import('mermaid').then(
      (m) => m.default,
      (err: unknown) => {
        mermaidPromise = null;
        throw err;
      },
    );
  }
  return mermaidPromise;
}

/** `mermaid`'s own theme name for the app's light/dark `Theme` (d4) — the
 * same `theme` value `useCodeTokens`/`tokenizeLines` get for Shiki. */
function mermaidThemeName(theme: Theme): 'default' | 'dark' {
  return theme === 'dark' ? 'dark' : 'default';
}

/** Every render (across the whole app) runs through this ONE chain, one at
 * a time — see this module's own doc. A rejection doesn't wedge the queue:
 * the NEXT enqueued render still runs (`.then(task, task)` — either branch
 * moves the chain forward), it just doesn't see the earlier rejection
 * itself; each caller gets its own promise back from `enqueue`, only the
 * ORDERING is shared. */
let renderQueue: Promise<void> = Promise.resolve();
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const result = renderQueue.then(task, task);
  renderQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** mermaid's own `render(id, text)` needs a fresh id per call — reused ids
 * across renders is how https://github.com/mermaid-js/mermaid issues about
 * stale/duplicate `<defs>` markers happen. Global, not per-diagram: two
 * diagrams rendering concurrently (queued one after another above) must
 * still never collide. */
let nextRenderId = 0;

export interface MermaidDiagramResult {
  /** A `data:image/svg+xml` URI — d2: mermaid's SVG string only ever
   * reaches the page through an `<img src>`, never `dangerouslySetInnerHTML`
   * or any other path that would let it run script. */
  dataUri: string;
  width: number;
  height: number;
}

/**
 * `svg`, parsed as HTML (an INERT document — `DOMParser` never executes
 * script or loads anything, even for a `<script>`/`<img>` tag) and its root
 * `<svg>` re-serialized as XML. `mermaid.render` under `securityLevel:
 * 'strict'` runs its output through DOMPurify configured for HTML rules
 * (mermaid's own choice, not this file's), so a label with an HTML entity
 * (`&nbsp;`) or a void element (`<br>`) comes back as valid HTML but NOT
 * well-formed XML — an unescaped `&nbsp;` has no meaning without an XML
 * DTD, and `<br>` with no matching `</br>` or self-closing `/>` isn't valid
 * XML either. An `<img src="data:image/svg+xml,...">` needs its payload to
 * actually BE well-formed XML (the browser parses it with an XML parser,
 * unlike inline `<svg>` markup in an HTML document, which tolerates HTML
 * syntax) — without this step, exactly that content (verified: `graph TD\n
 * A[line1<br>line2] --> B`, `A["a&nbsp;b"]`) left the `<img>` permanently
 * broken (its own `onerror`) in both Chromium and WebKit. `XMLSerializer`
 * on a node parsed by `DOMParser.parseFromString` with `'text/html'` (an
 * HTML parse, tolerant of exactly the malformed-XML-but-valid-HTML shapes
 * above) always emits well-formed XML for that node, since serialization
 * itself has no such ambiguity to preserve.
 */
function reserializeSvgAsXml(svg: string): string {
  const doc = new DOMParser().parseFromString(svg, 'text/html');
  const svgEl = doc.querySelector('svg');
  if (!svgEl) throw new Error('mermaid did not return an <svg> root element');
  return new XMLSerializer().serializeToString(svgEl);
}

/**
 * `svg`'s root `<svg>` element, resized: mermaid emits `width="100%"` plus
 * a `max-width: Npx` inline style on the root (meant for embedding the SVG
 * directly in the page, where it naturally fills its container) — inside
 * an `<img>` that gives the image NO intrinsic size at all (a 0×0 image
 * until something else constrains it), so this reads the size mermaid
 * already computed into `viewBox` (`"minX minY W H"`) and writes it back as
 * explicit `width`/`height` attributes instead, dropping the inline
 * `style` (the `<img>`'s own CSS — `max-width: 100%; height: auto`,
 * `Mermaid/MermaidDiagram.module.css` — replaces it, d2/d7).
 *
 * Pure string surgery on just the root tag (never a full XML parse or
 * serialize) — deliberately, so this is testable in vitest's plain `node`
 * environment (`vite.config.ts`'s `test.environment`) with no DOM/JSDOM
 * involved at all. Called on the ALREADY re-serialized (`reserializeSvgAsXml`,
 * above) XML string, but doesn't itself care either way — the root tag's
 * own shape (attribute quoting, `viewBox`) is identical before and after
 * that step.
 */
export function fixMermaidSvgRootSize(svg: string): { svg: string; width: number; height: number } {
  const match = /^<svg\b[^>]*>/.exec(svg);
  if (!match) throw new Error('mermaid did not return an <svg> root element');
  const rootTag = match[0];
  const viewBox = /\bviewBox="([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)"/.exec(rootTag);
  if (!viewBox) throw new Error('mermaid svg root has no viewBox');
  const width = Number(viewBox[3]);
  const height = Number(viewBox[4]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('mermaid svg root has an invalid viewBox');
  }
  const strippedTag = rootTag
    .replace(/\s+width="[^"]*"/, '')
    .replace(/\s+height="[^"]*"/, '')
    .replace(/\s+style="[^"]*"/, '');
  const resizedTag = strippedTag.replace(/^<svg/, `<svg width="${width}" height="${height}"`);
  return {
    svg: svg.slice(0, match.index) + resizedTag + svg.slice(match.index + rootTag.length),
    width,
    height,
  };
}

function toDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** Caps how many distinct (theme, text) renders this module keeps around at
 * once — an unbounded cache is a slow leak (a long review session touching
 * many files/mermaid blocks over time). ~100 is generous for anything a
 * single session actually shows at once. */
const CACHE_LIMIT = 100;

interface CacheEntry {
  promise: Promise<MermaidDiagramResult>;
  /** Set once `promise` resolves — `undefined` while pending AND after a
   * rejection (an error has no "peek" value; `peekMermaidDiagram` returns
   * `null` for both). */
  resolved?: MermaidDiagramResult;
}

/** Per (theme, text) — d4: "結果は（テキスト, テーマ）でキャッシュする".
 * Caches the PROMISE (including a rejected one, for invalid mermaid
 * syntax) rather than just the resolved value: two diagrams rendering the
 * exact same text at once (an unmodified block's base/head panes, side by
 * side — d6) share the one in-flight render instead of each separately
 * queuing its own. A GENUINE render/parse rejection stays cached
 * deliberately — the same text is deterministically invalid mermaid syntax
 * every time, so re-running `mermaid.render` on it again would only redo
 * the same failing work. An INFRASTRUCTURE failure (the `mermaid` chunk
 * itself failing to load) is NOT cached — see `renderMermaidDiagram`'s own
 * handling — since that has nothing to do with `text` and deserves a fresh
 * attempt. `evictMermaidDiagram` (below) is the third way an entry leaves
 * the cache: a caller discovering, after the fact, that a cached SUCCESS
 * doesn't actually hold up (an `<img>` that failed to decode the result).
 *
 * Iteration order doubles as recency order (a plain `Map`'s own guarantee):
 * {@link remember} always deletes-then-reinserts a key it touches, so the
 * OLDEST (least recently used/touched) entry is always whatever
 * `cache.keys().next()` yields — what {@link remember} evicts once the
 * cache is over {@link CACHE_LIMIT}. */
const cache = new Map<string, CacheEntry>();

function cacheKey(text: string, theme: Theme): string {
  return `${theme}\u0000${text}`;
}

/** Inserts/touches `key` as the MOST recently used entry, then evicts the
 * least recently used ones (the `Map`'s own front) until the cache is back
 * at {@link CACHE_LIMIT} — shared by a fresh render (a genuine insert) and
 * a cache hit (a touch, so a frequently-reused diagram survives longer than
 * one rendered once and never looked at again). */
function remember(key: string, entry: CacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/**
 * A synchronous peek at an ALREADY-resolved render for (text, theme) — lets
 * `Mermaid/MermaidDiagram.tsx` start in the `'ready'` state directly
 * (skipping the `'loading'` placeholder entirely) when this exact diagram
 * was already rendered earlier in the session — e.g. a hover doc/thread
 * popover reopening on a block whose diagram a rendered diff pane already
 * rendered, or vice versa. `null` while pending, on a cached rejection, or
 * when nothing has ever rendered this (text, theme) pair at all — every one
 * of those cases still needs the real {@link renderMermaidDiagram} call (or
 * its already in-flight promise) to get an answer.
 */
export function peekMermaidDiagram(text: string, theme: Theme): MermaidDiagramResult | null {
  return cache.get(cacheKey(text, theme))?.resolved ?? null;
}

/**
 * Drops any cached entry for (text, theme) — for a caller that discovers,
 * AFTER `renderMermaidDiagram` already resolved successfully, that the
 * result doesn't actually work (`Mermaid/MermaidDiagram.tsx`'s own `<img
 * onError>`: the browser's `data:image/svg+xml` decoder is the final word
 * on displayability, and can still refuse a result this module's own SVG
 * surgery/re-serialization didn't anticipate). Without this, that broken
 * result would stay cached as a "success" forever — `peekMermaidDiagram`
 * would keep handing it to every future mount of the same (text, theme),
 * each one flashing the same broken image before falling back. Deleting
 * (rather than caching some synthetic error value in its place) means the
 * NEXT render genuinely retries `mermaid.render` from scratch — the
 * simplest thing that can't itself be stale.
 */
export function evictMermaidDiagram(text: string, theme: Theme): void {
  cache.delete(cacheKey(text, theme));
}

/**
 * Renders `text` as a mermaid diagram for `theme` (d1/d2/d3/d4) — an
 * `<img>`-ready data URI plus the size to set on it (`fixMermaidSvgRootSize`
 * above). Rejects with mermaid's own error for invalid syntax; `Mermaid/
 * MermaidDiagram.tsx` is the one caller, and shows d5's
 * `diff.mermaid.failed` notice plus the plain code
 * display when this rejects.
 */
export function renderMermaidDiagram(text: string, theme: Theme): Promise<MermaidDiagramResult> {
  const key = cacheKey(text, theme);
  const existing = cache.get(key);
  if (existing) {
    remember(key, existing); // A hit counts as "recently used" too.
    return existing.promise;
  }
  // Built before `entry.promise` is assigned (the async task below only
  // ever runs as a later microtask, once this function has already
  // returned `entry.promise` and `remember` has stored `entry` itself —
  // never synchronously within `enqueue`) — `entry.resolved = value`
  // mutates this SAME object once the render settles, so `peekMermaidDiagram`
  // (reading it back out of `cache`) sees it too.
  const entry = {} as CacheEntry;
  entry.promise = enqueue(async () => {
    let mermaid: Mermaid;
    try {
      mermaid = await loadMermaidApi();
    } catch (err) {
      // An infrastructure failure (the `mermaid` chunk itself failing to
      // load — a network blip, e.g.), not a genuine parse/render error for
      // THIS text — `loadMermaidApi` already resets its own promise so the
      // next call re-imports, but this entry must ALSO not stay cached as
      // a rejection, or this one (text, theme) would never get to retry
      // even once the underlying problem clears up. Only delete if this is
      // still the entry currently in the cache — a defensive guard against
      // (in principle) racing a newer call for the same key.
      if (cache.get(key) === entry) cache.delete(key);
      throw err;
    }
    // `suppressErrorRendering` stops mermaid from ALSO drawing its own
    // error diagram into `document.body` before rethrowing on invalid
    // syntax — this app never wants that DOM element at all (the error is
    // shown entirely through `MermaidDiagram.tsx`'s own notice).
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: mermaidThemeName(theme),
      suppressErrorRendering: true,
    });
    const id = `serpiff-mermaid-${++nextRenderId}`;
    try {
      const { svg } = await mermaid.render(id, text);
      const fixed = fixMermaidSvgRootSize(reserializeSvgAsXml(svg));
      const value: MermaidDiagramResult = { dataUri: toDataUri(fixed.svg), width: fixed.width, height: fixed.height };
      entry.resolved = value;
      return value;
    } finally {
      // `mermaid.render` (with or without `suppressErrorRendering`)
      // creates a temporary `<div id="d<id>">` in `document.body` to
      // render into and normally removes it once it extracts the SVG —
      // but on its OWN error path it can rethrow without ever reaching
      // that cleanup, permanently leaking one such div per failed render
      // (ids are never reused — `nextRenderId` only counts up — so
      // nothing ever naturally removes an old one). Removed
      // unconditionally, in a `finally`, regardless of which path ran: a
      // no-op if `render` already cleaned up after itself on success.
      document.getElementById(`d${id}`)?.remove();
    }
  });
  remember(key, entry);
  return entry.promise;
}

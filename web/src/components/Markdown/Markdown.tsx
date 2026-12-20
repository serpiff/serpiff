import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import type { RenderedMarkdown } from '../../api/types';
import { collectTextNodes, rangeFromTextNodes } from '../DiffView/renderedDiffDom';
import { clearRowHighlights, emptyRowHighlightRanges, syncRowHighlights, type RowHighlightRanges } from '../DiffView/searchHighlightRegistry';
import { dropColorModeOnly } from '../../lib/colorModeOnly';
import { pinColorSchemeMedia } from '../../lib/colorSchemeMedia';
import { followExternalLink } from '../../lib/externalLinkClick';
import type { Theme } from '../../lib/highlighter';
import { splitCodeMatchesByLine } from '../../lib/renderedSearch';
import type { LineSearchMatches } from '../../lib/search';
import type { SuggestionContext } from '../../lib/suggestedChange';
import { useCodeTokens } from '../../lib/useCodeTokens';
import { wrapBlockParentText } from '../../lib/webkitHighlightWrap';
import { currentT, useT } from '../../i18n';
import { useAppStore } from '../../store';
import { IconButton } from '../IconButton/IconButton';
import { CopyIcon } from '../Icons/CopyIcon';
import { MermaidDiagram } from '../Mermaid/MermaidDiagram';
import { ShikiCode } from '../ShikiCode/ShikiCode';
import styles from './Markdown.module.css';
import { SuggestedChange } from './SuggestedChange';

interface Props {
  rendered: RenderedMarkdown;
  theme: Theme;
  className?: string;
  /** docs/design.md §20 "検索" 段階 2a "b5": one `LineSearchMatches` per
   * `rendered.segments` index (offsets into THAT segment's own searchable
   * text — `html`'s extracted text, or `code`'s raw `text`, the same space
   * `lib/search.ts`'s `searchCommentSegments` produces) — only
   * `ThreadCard.tsx`'s `CommentBody` ever passes this (while the bar is open
   * AND this exact comment has matches); `undefined` (every other caller —
   * `HoverTooltip.tsx` — or a comment with none) renders exactly as before
   * this prop existed. An `html` segment's matches highlight via the CSS
   * Custom Highlight API registry (`searchHighlightRegistry.ts`, shared with
   * `RenderedDiff.tsx`'s own html blocks — no DOM-overlay fallback here for
   * the rare runtime that lacks the API at all, unlike that component's own
   * `SearchHighlightBox`: a comment body is a much smaller, scrollable-with-
   * the-page surface than a whole rendered diff, so a match there simply
   * isn't visually marked on such a runtime rather than earning its own
   * second highlighting mechanism); a `code` segment's via `ShikiCode`'s own
   * `matches` prop, same as a rendered code block
   * (`lib/renderedSearch.ts`'s `splitCodeMatchesByLine`). */
  searchMatchesBySegment?: Map<number, LineSearchMatches>;
  /** Issue #375 (docs/design.md §16 "Suggested changes"): when given, a
   * top-level ```suggestion code segment is drawn as a change against
   * `original` (`SuggestedChange.tsx`) instead of as plain code. Only
   * `ThreadCard.tsx`'s `CommentBody` passes it — a thread comment is the one
   * place a suggestion means something; `undefined` (`HoverTooltip.tsx`)
   * renders a `suggestion` fence as ordinary code. */
  suggestion?: SuggestionContext;
  /** docs/design.md §47 "コードブロックのコピー" (Issue #1159): put a copy button on each `<pre>` of an
   * `html` segment. Opt-in: only Claude's chat bubbles and a Question's answer pass it. */
  copyCodeBlocks?: boolean;
}

/** Registers `matches`' `Range`s (resolved against `container`'s own text
 * nodes) into the shared CSS Custom Highlight API registry, replacing
 * whatever this same call registered last time, and clearing them entirely
 * on unmount — the `html`-segment half of `Props.searchMatchesBySegment`
 * (段階 2a "b5"). A no-op wherever the API isn't supported at all
 * (`syncRowHighlights`' own fallback).
 *
 * `html` (review c2, #158) is the exact string `dangerouslySetInnerHTML`
 * was given — not read inside this effect's own body (`collectTextNodes`
 * walks `ref.current`'s live DOM, not `html` itself), but it HAS to be a
 * dep anyway: `HtmlSegment` below runs `html` through
 * `pinColorSchemeMedia(html, theme)` first (and `dropColorModeOnly`, which
 * also removes elements), and a theme flip that changes
 * that result swaps `ref.current`'s whole subtree via
 * `dangerouslySetInnerHTML` WITHOUT `matches` itself changing at all.
 * Without `html` as a dep, this effect would never re-run then, leaving
 * `prevRef.current`'s `Range`s pointing at text nodes `dangerouslySetInnerHTML`
 * already discarded. */
function useHtmlSearchHighlights(matches: LineSearchMatches | undefined, html: string): React.RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement | null>(null);
  const prevRef = useRef<RowHighlightRanges>(emptyRowHighlightRanges());
  useLayoutEffect(() => () => clearRowHighlights(prevRef.current), []); // unmount only
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !matches || matches.length === 0) {
      prevRef.current = syncRowHighlights(prevRef.current, emptyRowHighlightRanges());
      return;
    }
    const index = collectTextNodes(el);
    const next = emptyRowHighlightRanges();
    for (const m of matches) {
      const range = rangeFromTextNodes(index, m.start, m.end);
      if (!range) continue;
      (m.current ? next.current : next.match).push(range);
    }
    prevRef.current = syncRowHighlights(prevRef.current, next);
  }, [matches, html]);
  return ref;
}

/** One `html` segment — `Markdown`'s ordinary `dangerouslySetInnerHTML` div,
 * plus (only when `matches` is given and non-empty) the same live-DOM Range
 * highlighting `useHtmlSearchHighlights` above computes. Split out from the
 * plain inline `<div>` 段階 1 used so that hook (and its `ref`) only ever
 * runs for a segment search actually cares about highlighting.
 *
 * `pinColorSchemeMedia` (docs/design.md §7 "テーマ" → "Markdown の
 * `<picture><source media>`", #158) runs here — the ONE place every
 * `<Markdown>` caller's `html` segment passes through — right before
 * `dangerouslySetInnerHTML`, so a `<source media="(prefers-color-scheme:
 * dark)">` README switch follows the app's own resolved `theme` instead of
 * the OS/webview's `prefers-color-scheme` underneath it. `useMemo` keyed
 * on `[html, theme]`. This never changes any TEXT `collectTextNodes`
 * extracts (only the `media` attribute), so `matches`' offsets themselves
 * stay valid across a theme flip — but it DOES replace the whole DOM
 * subtree under `ref.current` (`dangerouslySetInnerHTML`), so
 * `useHtmlSearchHighlights` above still needs `drawnHtml` as its own
 * dependency (review c2/c3) to re-resolve those offsets against the FRESH
 * nodes rather than leaving stale `Range`s pointing at ones
 * `dangerouslySetInnerHTML` already discarded.
 *
 * `dropColorModeOnly` (§7 "Markdown の `#gh-dark-mode-only` /
 * `#gh-light-mode-only`", #188) runs right next to it, in the same
 * `useMemo([html, theme])`: it REMOVES the `<a href>` / non-linked
 * `<img src>` marked for the other theme (GitHub hides them by CSS; here
 * the resolved `theme` decides, and a hidden image would still load). Unlike
 * the pin it changes the extracted text (a removed link's text), so the
 * search side counts offsets from the same html: `lib/search.ts`'s
 * `themedExtractHtmlText(theme)` and `lib/renderedMerge.ts`'s
 * `unitTextIndex(block, unitTag, theme)` run `dropColorModeOnly` before
 * counting. Word-diff offsets are taken from the drawn DOM itself.
 * `drawnHtml` as `useHtmlSearchHighlights`' dependency re-resolves the
 * Ranges after the swap.
 *
 * `wrapBlockParentText` (docs/design.md §19 "語単位の差分" "WebKit の匿名
 * ブロック", #648/#661) runs here too, after the pin and for the same
 * reason: every `<Markdown>` caller (comment bodies, the rendered diff,
 * hover, ...) passes through this one place, so WebKit paints a search
 * match / word diff on the text directly inside a list item that has a
 * nested list. It keeps the number, order and content of the text nodes,
 * so `matches`' offsets are unchanged. */
function HtmlSegment({
  html,
  theme,
  className,
  matches,
  copyCodeBlocks = false,
}: {
  html: string;
  theme: Theme;
  className?: string;
  matches?: LineSearchMatches;
  copyCodeBlocks?: boolean;
}) {
  const drawnHtml = useMemo(() => wrapBlockParentText(dropColorModeOnly(pinColorSchemeMedia(html, theme), theme)), [html, theme]);
  const ref = useHtmlSearchHighlights(matches, drawnHtml);
  const frames = useCodeFrames(ref, drawnHtml, copyCodeBlocks);
  return (
    <>
      <div ref={ref} className={className} dangerouslySetInnerHTML={{ __html: drawnHtml }} />
      {frames.map((frame) => createPortal(<CodeCopyButton frame={frame} />, frame))}
    </>
  );
}

/** Wraps every top-level (not nested in another `pre`) `<pre>` of the drawn HTML in a `.codeFrame` div
 * (once per draw: `dangerouslySetInnerHTML` throws the wrappers away whenever `drawnHtml` changes, and this
 * runs again then) and returns the frames for the copy buttons to be portaled into. Moving a `pre` shrinks
 * any `Range` pointing inside it, so a caller that opts in must not also pass search `matches` (none does). */
function useCodeFrames(ref: React.RefObject<HTMLDivElement | null>, drawnHtml: string, enabled: boolean): HTMLElement[] {
  const [frames, setFrames] = useState<HTMLElement[]>([]);
  useLayoutEffect(() => {
    const root = ref.current;
    const found: HTMLElement[] = [];
    if (enabled && root) {
      for (const pre of Array.from(root.querySelectorAll('pre'))) {
        if (pre.parentElement?.closest('pre')) continue; // nested in another pre
        let frame = pre.parentElement;
        if (!frame || !frame.classList.contains(styles.codeFrame)) {
          frame = document.createElement('div');
          frame.className = styles.codeFrame;
          pre.replaceWith(frame);
          frame.appendChild(pre);
        }
        found.push(frame);
      }
    }
    // The frames (the portals' targets) exist only after `dangerouslySetInnerHTML` has built the DOM.
    // Same elements as before: return the previous state, so React skips a needless re-render.
    // eslint-disable-next-line react/set-state-in-effect
    setFrames((prev) => (prev.length === found.length && prev.every((f, i) => f === found[i]) ? prev : found));
  }, [ref, drawnHtml, enabled]);
  return frames;
}

/** The copy button of one code block: puts the `<code>`'s text (minus one trailing newline) on the clipboard. */
function CodeCopyButton({ frame }: { frame: HTMLElement }) {
  const t = useT();
  const pushToast = useAppStore((s) => s.pushToast);
  function copy() {
    const pre = frame.querySelector(':scope > pre');
    // A single `code` child is the code; anything else (no `code`, extra markup) is the `pre`'s own text.
    const source = pre && pre.children.length === 1 && pre.firstElementChild?.tagName === 'CODE' ? pre.firstElementChild : pre;
    const text = (source?.textContent ?? '').replace(/\n$/, '');
    navigator.clipboard.writeText(text).then(
      () => pushToast(currentT()('markdown.codeCopied')),
      (err: unknown) =>
        pushToast(
          currentT()('claudeChat.copyFailed', {
            message: err instanceof Error ? err.message : currentT()('common.notAllowed'),
          }),
          'danger',
        ),
    );
  }
  return (
    <IconButton className={styles.codeCopyBtn} frame="outline" label={t('markdown.copyCode')} onClick={copy}>
      <CopyIcon size={14} />
    </IconButton>
  );
}

/** One `code` segment: Shiki-tokenized the same way every other code view
 * in the app is (`lib/useCodeTokens.ts` — the same hook `HoverTooltip.tsx`
 * uses for its signature band), falling back to a plain `<pre>` while
 * tokens are pending or `lang` is unrecognized (`ShikiCode`'s own
 * fallback). `lang: null` (an unfenced/indented block, or a fence with no
 * info string) still renders through `useCodeTokens`/`tokenizeLines`,
 * which already treats a `null` language as "don't highlight" — no special
 * case needed here.
 *
 * `lang === 'mermaid'` (M4 #128, docs/design.md §19 "mermaid" d8) instead
 * draws the diagram (`Mermaid/MermaidDiagram.tsx`, the SAME component
 * `RenderedDiff.tsx`'s `CodeBlockPane` uses) — a thread comment's body and
 * a hover's doc get mermaid diagrams too, not just the rendered diff.
 * `searchMatches` (段階 2a "b5") is this segment's own block-relative match
 * offsets, split per line (`splitCodeMatchesByLine`) for `ShikiCode`'s own
 * `matches` prop — `undefined` renders exactly as before that prop existed. */
function CodeSegment({
  lang,
  text,
  theme,
  searchMatches,
}: {
  lang: string | null;
  text: string;
  theme: Theme;
  searchMatches?: LineSearchMatches;
}) {
  const tokens = useCodeTokens(text, lang, theme);
  const perLineMatches = searchMatches && searchMatches.length > 0 ? splitCodeMatchesByLine(text, searchMatches) : undefined;
  const codeInner = <ShikiCode tokens={tokens} text={text} matches={perLineMatches} />;
  return (
    <pre className={styles.pre}>
      <code>{lang === 'mermaid' ? <MermaidDiagram text={text} theme={theme} fallback={codeInner} /> : codeInner}</code>
    </pre>
  );
}

/**
 * Finds the http(s) link (if any) a click/auxclick landed on, for
 * `handleClick`/`handleAuxClick` below. `null` for anything that isn't
 * actually a link a viewer could mean to follow:
 * - no `<a href>` ancestor of the event target at all, or one that isn't
 *   even inside THIS `<Markdown>` instance (`e.currentTarget.contains`) —
 *   defensive: `closest` searches the whole ancestor chain, which could in
 *   principle reach past this component's own root into whatever rendered
 *   it, though nothing in this app currently nests a `<Markdown>` inside
 *   another clickable wrapper.
 * - an `href` that fails to parse as a URL at all (`new URL(href, ...)`
 *   throwing).
 * - anything other than `http:`/`https:` (e.g. `mailto:`) — left to the
 *   browser's own default handling rather than intercepted here.
 */
function resolveLinkClick(e: React.MouseEvent<HTMLDivElement>): URL | null {
  const target = e.target as HTMLElement;
  const anchor = target.closest('a[href]');
  if (!anchor || !e.currentTarget.contains(anchor)) return null;
  const href = anchor.getAttribute('href');
  if (!href) return null;

  let url: URL;
  try {
    url = new URL(href, window.location.href);
  } catch {
    return null; // An unparsable href — nothing sensible to do with it.
  }
  return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
}

/**
 * Hands an http(s) link click/middle-click off to
 * `lib/externalLinkClick.ts`'s `followExternalLink` instead of letting the
 * browser navigate normally (docs/design.md §17 "外部リンク") — shared by
 * `handleClick` (left click) and `handleAuxClick` (middle click) below,
 * once each has already decided (via `resolveLinkClick`) that this event
 * is actually one to act on.
 *
 * `followExternalLink`'s own same-origin guard is defense in depth here
 * (review fix c2): the SERVER already strips a relative/protocol-relative
 * link's `href` entirely before this HTML ever reaches the client
 * (`ammonia::UrlRelative::Deny`, `crates/core/src/markdown.rs`'s
 * `sanitizer`; a Claude chat message's HTML goes through
 * `suggestions/render.rs`'s `sanitizer_with(true)`, also `Deny`), so a same-origin `url` here would mean that guarantee
 * somehow didn't hold — `preventDefault` has already kept the browser from
 * navigating THIS window there on its own, and there is nothing sensible
 * left to do (serpiff has no in-app router for a same-origin link to
 * point at), so this just stops rather than treating it as an external
 * link.
 */
function followLinkClick(e: React.MouseEvent<HTMLDivElement>, url: URL) {
  e.preventDefault();
  followExternalLink(url.href);
}

/** Left click (`button === 0`) — the ordinary case. `e.defaultPrevented`
 * (already handled by something else — nothing currently does this inside
 * rendered Markdown, but this is a delegated listener over content this
 * component doesn't fully control the shape of) and any button other than
 * the primary one are left alone; a middle click is `handleAuxClick`'s
 * job, not this one's (browsers don't fire `click` for a middle click at
 * all — see `handleAuxClick`'s own doc). */
function handleClick(e: React.MouseEvent<HTMLDivElement>) {
  if (e.defaultPrevented || e.button !== 0) return;
  const url = resolveLinkClick(e);
  if (url) followLinkClick(e, url);
}

/** Middle click. A browser's own default for middle-clicking a plain `<a>`
 * is "open in a new tab/window" — inside the Tauri app that would be
 * WebView2's own new-window path, not `on_navigation` (which only governs
 * navigation of the EXISTING window), so a rendered link's middle click has
 * to be intercepted here too, the same way `handleClick` intercepts a left
 * click, rather than only relying on `handleClick`. */
function handleAuxClick(e: React.MouseEvent<HTMLDivElement>) {
  if (e.defaultPrevented || e.button !== 1) return;
  const url = resolveLinkClick(e);
  if (url) followLinkClick(e, url);
}

/**
 * Renders a document the server rendered with `serpiff_core::markdown::render_comment` (comment
 * bodies: threads, drafts, Conversation) or `render` (hover docs, check output) (M4 "Markdown" k1,
 * docs/design.md §19 "Markdown") — used for a thread comment's body
 * (`ThreadCard.tsx`'s `CommentBody`) and a hover's doc (`HoverTooltip.tsx`).
 *
 * Renders `rendered.segments` in order: an `html` segment goes straight
 * into `dangerouslySetInnerHTML` — safe because the SERVER already ran it
 * through `ammonia` (`crates/core/src/markdown.rs`'s own doc comment calls
 * this out as the actual trust boundary; nothing here re-sanitizes or
 * otherwise second-guesses it) — and a `code` segment goes through
 * `CodeSegment` above (or, for a top-level `suggestion` fence when the
 * `suggestion` prop is given, `SuggestedChange`).
 */
export function Markdown({ rendered, theme, className, searchMatchesBySegment, suggestion, copyCodeBlocks }: Props) {
  return (
    <div
      className={className ? `${styles.markdown} ${className}` : styles.markdown}
      onClick={handleClick}
      onAuxClick={handleAuxClick}
    >
      {rendered.segments.map((seg, i) =>
        seg.type === 'html' ? (
          <HtmlSegment key={i} html={seg.html} theme={theme} className={styles.html} matches={searchMatchesBySegment?.get(i)} copyCodeBlocks={copyCodeBlocks} />
        ) : suggestion && seg.lang === 'suggestion' ? (
          <SuggestedChange key={i} text={seg.text} startLine={seg.start_line} endLine={seg.end_line} suggestion={suggestion} theme={theme} searchMatches={searchMatchesBySegment?.get(i)} />
        ) : (
          <CodeSegment key={i} lang={seg.lang} text={seg.text} theme={theme} searchMatches={searchMatchesBySegment?.get(i)} />
        ),
      )}
    </div>
  );
}

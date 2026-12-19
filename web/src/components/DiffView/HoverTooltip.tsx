import { Fragment, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import type { DeclRef, LspThisDecl, RenderedMarkdown } from '../../api/types';
import { useT } from '../../i18n';
import type { T } from '../../i18n';
import type { Theme } from '../../lib/highlighter';
import { peekHintText } from '../../lib/peekHint';
import { definitionsTitle, resolveDefinitionCandidates } from '../../lib/definitionCandidates';
import type { UnavailableReason } from '../../lib/lspUnavailableText';
import { useCodeTokens } from '../../lib/useCodeTokens';
import { RefreshIcon } from '../Icons/RefreshIcon';
import { Markdown } from '../Markdown/Markdown';
import { ShikiCode } from '../ShikiCode/ShikiCode';
import styles from './HoverTooltip.module.css';

interface Props {
  /** The FIRST fence (tagged with the request's own `language`, see below)
   * in the language server's hover (`LspHoverResponse.signature`, M4
   * "Markdown" k1, docs/design.md §19) — highlighted with Shiki below, same
   * as before this stage moved rendering server-side. `null` when the
   * language server had nothing to say at this position (or its hover had
   * no such fence at all). */
  signature: string | null;
  /** Everything else in the hover, already rendered server-side
   * (`LspHoverResponse.doc`) — shown via `<Markdown>`. `null` when nothing
   * is left to show. */
  doc: RenderedMarkdown | null;
  /** The hovered position's own LSP language (`LspHoverResponse.language`,
   * `"go"`/`"typescript"`/`"rust"`/`"kotlin"`, docs/design.md §8/§9) — which
   * Shiki grammar highlights `signature`. Every current language id already
   * matches a Shiki grammar id directly (`useCodeTokens`'s own
   * `LANG_ALIASES` only needs to translate a fence tag's SHORTHAND
   * spelling, e.g. GitHub's ```ts, not this field, which is never a
   * shorthand). */
  language: string;
  /** The enclosing class or interface of a polymorphic `this`
   * (`LspHoverResponse.this_decl`, Issues #168 and #193, docs/design.md §8
   * "hover の応答"'s `this_decl`, §9 "ホバー") — appended after `signature`
   * in the SAME line, as ` (class Foo)` / ` (interface I)`, in
   * `--text-muted` (not Shiki-highlighted, and `signature` itself is never
   * rewritten). `null` for every hover this doesn't apply to — which is
   * most of them. */
  thisDecl: LspThisDecl | null;
  /** Where the hovered identifier is defined, per `LspHoverResponse.target`
   * — `null` when the language server has no definition at all for this
   * position (a keyword, a literal, whitespace, ...). Review state (A/M/D,
   * Viewed) is
   * deliberately NOT shown here: this tooltip answers "where is this
   * defined", not "have I reviewed it" — the latter is what the reader is
   * looking at already, on the line they're hovering. */
  target: DeclRef | null;
  /** All the definitions when there are several (`LspHoverResponse.targets`): the location line
   * says `· N definitions` when more than one distinct declaration remains (docs/design.md §10
   * 「定義が複数あるとき」, the same count the Ctrl/Cmd+click list shows, without dropping the
   * one under the pointer). */
  targets?: readonly DeclRef[];
  /** Where to anchor the tooltip — the pointer's latest position
   * (`useHoverIdentifier`'s `point`), in viewport coordinates. */
  point: { x: number; y: number };
  theme: Theme;
}

/** `text` with a `<wbr>` after each `/`, so a long path wraps at a directory boundary (the
 * text content is unchanged). */
function breakAfterSlashes(text: string) {
  return text.split('/').map((part, i, all) => (
    <Fragment key={i}>
      {part}
      {i < all.length - 1 && '/'}
      {i < all.length - 1 && <wbr />}
    </Fragment>
  ));
}

/**
 * `target`'s location, in the one line this tooltip shows under the
 * signature/doc — the reader wants to know where the hovered identifier is
 * DEFINED, not the reviewing state of whatever declaration they're
 * currently sitting inside (that's already on screen; see this file's
 * `target` prop doc). `null` (no line at all) when there's no target to
 * report.
 */
function targetLocationText(target: DeclRef | null, t: T): string | null {
  if (target === null) return null;
  // The user asked for just this one word, no path — a GOROOT/module-cache
  // path is an implementation detail the reviewer has no way to open
  // anyway (M3 doesn't peek outside the repo).
  if (!target.in_repo) return t('diff.hover.external');
  return `${target.path}:${target.start_line}`;
}

/**
 * A pointer-anchored tooltip showing the language server's hover (gopls for
 * Go, `tsc --lsp --stdio` for TypeScript — docs/design.md §8) — a
 * Shiki-highlighted `signature` band, then a muted line naming where the
 * hovered identifier is defined (when resolvable), then the rendered `doc`
 * (M4 "Markdown" k1, docs/design.md §19 and §9 "ホバー"). `pointer-events:
 * none` (HoverTooltip.module.css) and `position: fixed`, flipped above the
 * pointer when it wouldn't fit below.
 *
 * Renders nothing (`null`) when there is genuinely nothing to show — no
 * `signature`, no `doc`, AND no `target` — rather than an empty box: the
 * language server returns nothing at all for a bare whitespace/comment
 * position that also has no definition, and that's not worth a tooltip at
 * all. The caller is separately responsible for not rendering this at all
 * when the hovered position is itself a definition site, or (Go only) a
 * builtin (`LspHoverResponse.suppressed`) — that's a "don't show a tooltip
 * here" decision made at the call site, not something this component can
 * see (it never receives that flag).
 *
 * Rendered through a PORTAL to `document.body` (not inline where this
 * component is mounted): both call sites (`SplitDiff.tsx`'s main grid and
 * `PeekPanel.tsx`'s own body) sit inside a virtualizer item positioned via
 * a CSS `transform` — and a `transform`ed ancestor becomes the
 * containing block for any `position: fixed` descendant (per the CSS
 * spec), so without the portal this tooltip's `top`/`left` would resolve
 * relative to THAT item instead of the viewport, and `.grid`'s own
 * `overflow: hidden` (SplitDiff.module.css) would clip it besides. A
 * portal renders the actual DOM node as a child of `document.body`,
 * sidestepping both: React's event/context tree still treats it as a
 * child of whichever `HoverTooltip` call site rendered it, only its DOM
 * position changes.
 */
export function HoverTooltip({ signature, doc, target, targets, language, thisDecl, point, theme }: Props) {
  const t = useT();
  // The text actually shown/tokenized for `signature` — trimmed of any
  // trailing newline ONLY when `thisDecl` is set (Issues #168, #193): a
  // `hover_doc`-cleaned signature can still end in a blank line (e.g.
  // `"this: this\n"`, a blank line right before the closing fence
  // `hover_doc` leaves alone), and appending `thisDecl`'s `<span>` as
  // `ShikiCode`'s `trailing` puts it after that LAST rendered line — which,
  // untrimmed, is the empty one, not the `this: this` line a reader is
  // actually looking at. The SAME trimmed string must go to both
  // `useCodeTokens` (below) and `ShikiCode`'s own `text` prop, or Shiki's
  // tokens would still carry the untrimmed line while the fallback/measured
  // text doesn't. `signature` itself (the prop, and the `!== null`
  // check below) is never altered — this is a display-only derivation, and
  // `ShikiCode` itself is unchanged.
  // The type-position signature `"this"` (Issue #193) goes through the same
  // expression.
  const signatureText = thisDecl !== null ? (signature ?? '').trimEnd() : (signature ?? '');
  // Highlights `signatureText` once it/`theme` settle — the same worker
  // round-trip `SplitDiff`'s own `useDiffTokens` uses, shared via
  // `lib/useCodeTokens.ts` with `Markdown.tsx`'s own `code` segments.
  // `language` (not a hardcoded `'go'`, Issue #40 stage 2) is the request's
  // own LSP language — see this component's `language` prop doc.
  const codeTokens = useCodeTokens(signatureText, language, theme);
  const ref = useRef<HTMLDivElement>(null);
  // The band (signature) and the doc wrapper are each capped in CSS to 8
  // lines — these two refs let the layout effect below tell whether that
  // cap actually cut anything off, so the fade-out cue (`.truncated`,
  // HoverTooltip.module.css) only appears when there's really more content
  // hiding, never over a line that just happens to sit at the cap
  // (2026-09-19, from the first real-app look at long hovers).
  const bandRef = useRef<HTMLPreElement>(null);
  const docRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<{
    top: number;
    left: number;
    visible: boolean;
    bandTruncated: boolean;
    docTruncated: boolean;
  }>({
    top: point.y + 16,
    left: point.x,
    visible: false,
    bandTruncated: false,
    docTruncated: false,
  });

  const locationText = targetLocationText(target, t);
  const hintText = peekHintText(target, t);
  const outcome = targets && targets.length > 1 ? resolveDefinitionCandidates(targets, () => false) : null;
  const definitionCount = outcome?.kind === 'many' ? outcome.candidates.length : 0;

  // Positions (and flips, if it wouldn't fit below the pointer) AFTER the
  // real content has laid out and been measured — a `useLayoutEffect` so
  // this happens before paint, avoiding a visible jump from "below" to
  // "above". `visible` starts `false` (see `placement`'s initializer) so
  // the very first frame, before this has ever measured anything, doesn't
  // flash the tooltip at a possibly-wrong (off-screen) guess.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const belowTop = point.y + 16;
    const fitsBelow = belowTop + rect.height <= window.innerHeight - margin;
    const top = fitsBelow ? belowTop : Math.max(margin, point.y - rect.height - 8);
    const left = Math.min(Math.max(margin, point.x), window.innerWidth - rect.width - margin);
    // The band and the doc wrapper are capped by CSS (`.code`/`.doc`,
    // HoverTooltip.module.css) — `scrollHeight > clientHeight` is true only
    // when the cap actually clipped something, which is what decides
    // whether the fade-out cue shows (see the two refs' own doc comment
    // above). `codeTokens` is a dep below: before Shiki's tokens land, the
    // band is one bare text node, which can lay out at a different height
    // than the tokenized `<span>`s that replace it (measured in headless
    // Chromium, 2026-09-19 — a stale `bandTruncated` from that pre-Shiki
    // pass would otherwise stick until the pointer next moves, since
    // nothing else in this effect's deps changes when tokens arrive).
    const bandEl = bandRef.current;
    const docEl = docRef.current;
    setPlacement({
      top,
      left,
      visible: true,
      bandTruncated: bandEl ? bandEl.scrollHeight > bandEl.clientHeight : false,
      docTruncated: docEl ? docEl.scrollHeight > docEl.clientHeight : false,
    });
  }, [point.x, point.y, signature, doc, target, thisDecl, codeTokens, t]);

  if (signature === null && doc === null && locationText === null) return null;

  return createPortal(
    <div
      ref={ref}
      role="tooltip"
      className={`${styles.tooltip}${placement.visible ? ` ${styles.visible}` : ''}`}
      style={{ top: placement.top, left: placement.left }}
    >
      {signature !== null && (
        <pre ref={bandRef} className={`${styles.code}${placement.bandTruncated ? ` ${styles.truncated}` : ''}`}>
          <code>
            <ShikiCode
              tokens={codeTokens}
              text={signatureText}
              trailing={
                thisDecl !== null && (
                  <span className={styles.thisDecl}>
                    {' '}
                    ({thisDecl.kind} {thisDecl.name})
                  </span>
                )
              }
            />
          </code>
        </pre>
      )}
      {locationText !== null && (
        <div className={styles.location}>
          {breakAfterSlashes(locationText)}
          {definitionCount > 0 && (
            <span className={styles.hint}>
              {' · '}
              <span className={styles.nowrap}>{definitionsTitle(definitionCount, t)}</span>
            </span>
          )}
          {hintText !== null && (
            <span className={styles.hint}>
              {' · '}
              <span className={styles.nowrap}>{hintText}</span>
            </span>
          )}
        </div>
      )}
      {doc !== null && (
        <div ref={docRef} className={`${styles.doc}${placement.docTruncated ? ` ${styles.truncated}` : ''}`}>
          <Markdown rendered={doc} theme={theme} />
        </div>
      )}
    </div>,
    document.body,
  );
}

/**
 * The hover tooltip when there is no hover to show but a reason (docs/design.md §8 「出ない理由を見せる」,
 * Issue #281): one muted line — `--text-muted`, no Shiki, no location, no doc — at the same place
 * a real hover would be. A `busy` reason (a server coming up) wears a spinning mark; the caller
 * keeps asking, so the real {@link HoverTooltip} replaces this one when the server is ready.
 * Placed and portaled like {@link HoverTooltip}.
 */
export function HoverReasonTooltip({
  reason,
  point,
  announced = true,
  danger = false,
}: {
  reason: UnavailableReason;
  point: { x: number; y: number };
  /** `false` for the click's reason (`ClickNote`, docs/design.md §8 「出ない理由を見せる」 ピーク): its live region
   * announces it, so this one is hidden from assistive technology. */
  announced?: boolean;
  /** `--danger` instead of `--text-muted` (a click's failure). */
  danger?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState({ top: point.y + 16, left: point.x, visible: false });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const belowTop = point.y + 16;
    const fitsBelow = belowTop + rect.height <= window.innerHeight - margin;
    const top = fitsBelow ? belowTop : Math.max(margin, point.y - rect.height - 8);
    const left = Math.min(Math.max(margin, point.x), window.innerWidth - rect.width - margin);
    setPlacement({ top, left, visible: true });
  }, [point.x, point.y, reason.text]);
  return createPortal(
    <div
      ref={ref}
      role={announced ? 'tooltip' : undefined}
      aria-hidden={announced ? undefined : true}
      data-hover-reason
      className={`${styles.tooltip} ${styles.reason}${danger ? ` ${styles.reasonDanger}` : ''}${placement.visible ? ` ${styles.visible}` : ''}`}
      style={{ top: placement.top, left: placement.left }}
    >
      {reason.busy && <RefreshIcon size={11} className={styles.reasonSpinner} />}
      <span>{reason.text}</span>
    </div>,
    document.body,
  );
}

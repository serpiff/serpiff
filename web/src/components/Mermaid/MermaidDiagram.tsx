import { useEffect, useState } from 'react';

import { useT } from '../../i18n';
import type { Theme } from '../../lib/highlighter';
import { evictMermaidDiagram, peekMermaidDiagram, renderMermaidDiagram } from '../../lib/mermaid';
import styles from './MermaidDiagram.module.css';

interface Props {
  /** The fenced block's raw content (never the fence lines themselves). */
  text: string;
  theme: Theme;
  /** What to show instead of the diagram — the SAME plain code display the
   * caller would otherwise render for this block (`ShikiCode`, wrapped in
   * whatever `<pre>`/`<code>` that caller already uses): while the diagram
   * is loading (d1's own "avoid a big layout jump", roughly the same shape
   * as the final rendered block for a small/medium diagram), and instead
   * of it entirely on a render error (d5) or genuinely empty content. */
  fallback: React.ReactNode;
}

type State =
  | { status: 'loading' }
  | { status: 'error'; message: string; svgFailed?: boolean }
  | { status: 'ready'; dataUri: string; width: number; height: number };

/** The two inputs a render actually depends on — same shape/reason as
 * `lib/useCodeTokens.ts`'s own `CodeTokensKey`, see this component's own
 * doc on why `state` resets during render rather than from inside the
 * effect below. */
interface RenderKey {
  text: string;
  theme: Theme;
}

function sameKey(a: RenderKey, b: RenderKey): boolean {
  return a.text === b.text && a.theme === b.theme;
}

/** The initial/reset `State` for (text, theme) — a synchronous
 * {@link peekMermaidDiagram} check, so re-mounting/re-keying on a diagram
 * this session ALREADY rendered (a hover doc reopening on a block a
 * rendered diff pane already drew, or vice versa) starts straight at
 * `'ready'` instead of flashing the code fallback first. Only ever an
 * optimization: `'loading'` is always correct too (the effect below will
 * reach the same `'ready'` state shortly after, via the cache hit
 * `renderMermaidDiagram` itself also takes) — this only skips the visible
 * flash/layout jump for the common case where the answer is already known. */
function initialState(key: RenderKey): State {
  const cached = peekMermaidDiagram(key.text, key.theme);
  return cached ? { status: 'ready', ...cached } : { status: 'loading' };
}

/**
 * Renders one mermaid code block's diagram (M4 "Markdown", #128,
 * docs/design.md §19 "mermaid") — shared by `RenderedDiff.tsx`'s
 * `CodeBlockPane` (d1, d6) and `Markdown.tsx`'s `CodeSegment` (d8), so a
 * thread body/hover doc and a rendered diff draw mermaid blocks exactly the
 * same way. All the actual rendering (lazy `import('mermaid')`, theme,
 * caching, the security-level/`<img>` decision) lives in `lib/mermaid.ts`;
 * this component is just the loading/error/ready state machine around one
 * `renderMermaidDiagram` call.
 *
 * Genuinely empty content (`text.trim() === ''`, d1's own "空の mermaid
 * ブロックは d5 と同じくコード表示に戻す") never calls `renderMermaidDiagram`
 * at all — there's nothing for mermaid to parse, and doing so would just
 * surface a syntax error for content nobody wrote. `RenderedDiff.tsx` skips
 * this component entirely in that case instead (its `units.length === 0`
 * check), since an empty rendered-diff block also has no `Unit` to anchor a
 * comment mark to; `Markdown.tsx` still routes through here (a thread body/
 * hover doc has no such concept), which is why this component makes the
 * same check itself rather than trusting every caller to.
 *
 * `state` resets to `initialState(key)` the instant `text`/`theme` change —
 * done DURING RENDER (comparing against the last-seen `(text, theme)`,
 * React's documented "adjusting state when a prop changes" pattern), not
 * from inside the effect below, for the exact same reason `useCodeTokens`
 * does it that way (that hook's own doc): clearing it from the effect
 * would leave a window — one frame, or the whole render round-trip while
 * it's in flight — showing the OLD diagram/error under the NEW `text`.
 */
export function MermaidDiagram({ text, theme, fallback }: Props) {
  const t = useT();
  const isEmpty = text.trim() === '';
  const key: RenderKey = { text, theme };
  const [state, setState] = useState<State>(() => initialState(key));
  const [prevKey, setPrevKey] = useState<RenderKey>(key);

  if (!sameKey(prevKey, key)) {
    setPrevKey(key);
    setState(initialState(key));
  }

  useEffect(() => {
    if (isEmpty) return;
    let cancelled = false;
    renderMermaidDiagram(text, theme).then(
      (result) => {
        if (!cancelled) setState({ status: 'ready', ...result });
      },
      (err: unknown) => {
        if (!cancelled) setState({ status: 'error', message: err instanceof Error ? err.message : String(err) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [text, theme, isEmpty]);

  if (!isEmpty && state.status === 'ready') {
    return (
      <img
        className={styles.diagram}
        src={state.dataUri}
        width={state.width}
        height={state.height}
        alt={t('diff.mermaid.diagram')}
        // Even after `lib/mermaid.ts`'s own XML re-serialization, the
        // browser's OWN `data:image/svg+xml` decoder is the final word on
        // whether the result is actually displayable (unforeseen malformed
        // shapes, an unsupported SVG feature, ...) — falls back to the
        // plain code display + an error notice, same as a `mermaid.render`
        // rejection. `evictMermaidDiagram` drops the shared cache entry
        // too, not just this component's own `state`: `renderMermaidDiagram`
        // already resolved successfully as far as the cache is concerned,
        // so without this every FUTURE mount of the same (text, theme)
        // would keep starting from `initialState`'s cache peek — flashing
        // this same broken image before landing back on the error state,
        // forever, instead of genuinely retrying.
        onError={() => {
          evictMermaidDiagram(text, theme);
          setState({ status: 'error', message: '', svgFailed: true });
        }}
      />
    );
  }

  return (
    <>
      {!isEmpty && state.status === 'error' && (
        // mermaid's own parse errors are often several lines (a
        // pointer/caret under the offending token, ...) — only the FIRST
        // line fits this one-line notice; the full message is still there
        // in the `title` (a native tooltip) for anyone who wants it.
        <p className={styles.error} title={state.svgFailed ? t('diff.mermaid.svgFailed') : state.message}>
          {t('diff.mermaid.failed', { message: (state.svgFailed ? t('diff.mermaid.svgFailed') : state.message).split('\n')[0] })}
        </p>
      )}
      {fallback}
    </>
  );
}

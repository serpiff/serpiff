import { useRef, useState } from 'react';

import type { StorybookSide, StoryPair } from '../../api/types';
import { useT } from '../../i18n';
import { externalLinkClickHandlers } from '../../lib/externalLinkClick';
import { clampStoryFrameHeight, DEFAULT_STORY_FRAME_HEIGHT } from '../../lib/storyFrameHeight';
import { storyBadge, storyIframeUrl, storyOpenUrl } from '../../lib/storybook';
import styles from './StoryFrame.module.css';

interface Props {
  story: StoryPair;
  base: StorybookSide;
  head: StorybookSide;
}

/**
 * One story's own preview (Issue #161, docs/design.md §21 "web") — a 2-up
 * pair of `iframe.html?id=<id>&viewMode=story` frames when the story exists
 * on both sides, or a single frame (full width) when it's `added`/`removed`
 * (only one side actually has a build to point an iframe at — showing an
 * empty pane next to it would say nothing useful). `base.url`/`head.url`
 * are only read when `story.base`/`story.head` say that side has this
 * story — which (per `core::storybook::pair_stories`'s own doc) only
 * happens once that side is actually `ready`, so `url` is never `undefined`
 * here in practice; the `?? null` fallbacks are defensive, not expected.
 *
 * `sandbox="allow-scripts allow-same-origin allow-forms allow-popups"`,
 * deliberately WITHOUT `allow-top-navigation` (docs/design.md §21: the
 * build output is untrusted PR content on its own origin — letting it
 * navigate the TOP window, rather than just itself, would let it replace
 * this app's own page).
 */
export function StoryFrame({ story, base, head }: Props) {
  const t = useT();
  const [height, setHeight] = useState(DEFAULT_STORY_FRAME_HEIGHT);
  const dragStart = useRef<{ startY: number; startHeight: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStart.current = { startY: e.clientY, startHeight: height };
    setDragging(true);
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStart.current) return;
    const dy = e.clientY - dragStart.current.startY;
    setHeight(clampStoryFrameHeight(dragStart.current.startHeight + dy));
  }

  function endDrag(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStart.current) return;
    dragStart.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

  // Review "m3": only "added"/"removed" once the OTHER side has actually
  // settled (ready or absent) — see `storyBadge`'s own doc for why a
  // still-building/queued/failed other side must not guess yet.
  const badge = storyBadge(story, base.state, head.state);
  // Prefers head (the PR's current version — what a reviewer is most
  // likely poking at) for "Open in browser", falling back to base for a
  // `removed` story that has no head at all. Not specified by the design
  // doc, which only ever describes a single link.
  const openSide = story.head ? head : base;
  const openHref = openSide.url ? storyOpenUrl(openSide.url, story.id) : null;

  return (
    <div className={styles.frame}>
      <div className={styles.heading}>
        <span className={styles.title}>
          {story.title} · {story.name}
        </span>
        {badge && <span className={badge === 'added' ? styles.added : styles.removed}>{t(badge === 'added' ? 'diff.storybook.added' : 'diff.storybook.removed')}</span>}
        {openHref && (
          <a href={openHref} className={styles.openLink} {...externalLinkClickHandlers(openHref)}>
            {t('diff.storybook.openInBrowser')}
          </a>
        )}
      </div>
      <div className={styles.panes} style={{ height }}>
        {story.base && base.url && (
          <div className={styles.pane}>
            <iframe
              // Review "s5": while dragging the resizer below, a
              // cross-origin iframe's own document would otherwise swallow
              // `pointermove`/`pointerup` the instant the cursor crosses
              // into it (pointer capture keeps THIS element's own listeners
              // firing regardless, but the iframe still visually "steals"
              // hover/cursor feedback without this) — disabled only for the
              // drag's duration, never otherwise.
              className={dragging ? `${styles.iframe} ${styles.iframeInert}` : styles.iframe}
              src={storyIframeUrl(base.url, story.id)}
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
              // Review "s10": never send this app's own URL (which a
              // referrer header would otherwise leak) to PR-controlled
              // Storybook content.
              referrerPolicy="no-referrer"
              title={t('diff.storybook.frameBase', { story: `${story.title} · ${story.name}` })}
            />
          </div>
        )}
        {story.head && head.url && (
          <div className={styles.pane}>
            <iframe
              className={dragging ? `${styles.iframe} ${styles.iframeInert}` : styles.iframe}
              src={storyIframeUrl(head.url, story.id)}
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
              referrerPolicy="no-referrer"
              title={t('diff.storybook.frameHead', { story: `${story.title} · ${story.name}` })}
            />
          </div>
        )}
      </div>
      <div
        className={dragging ? `${styles.resizer} ${styles.active}` : styles.resizer}
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('diff.storybook.resizePreview', { story: `${story.title} · ${story.name}` })}
        aria-valuenow={height}
        tabIndex={0}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            setHeight((h) => clampStoryFrameHeight(h - 16));
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            setHeight((h) => clampStoryFrameHeight(h + 16));
          }
        }}
      />
    </div>
  );
}

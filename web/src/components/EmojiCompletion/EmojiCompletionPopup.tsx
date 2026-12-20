import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { createPortal } from 'react-dom';

import { useT } from '../../i18n';
import type { EmojiCandidate } from '../../lib/emojiCompletion';
import { placePopover } from '../../lib/popoverPlacement';
import { registerPressAttachment } from '../../lib/searchBar';
import { getCaretCoordinates } from '../../lib/textareaCaret';
import styles from './EmojiCompletionPopup.module.css';

interface Props {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** The offset of the `:` that starts the typed name; the list opens under it and stays there while typing. */
  anchor: number;
  /** The textarea's text (what wraps the line the `:` is on). */
  value: string;
  /** The listbox's id (the textarea's `aria-controls`). */
  listboxId: string;
  optionId: (index: number) => string;
  candidates: readonly EmojiCandidate[];
  active: number;
  onSelect: (index: number) => void;
}

/**
 * The emoji candidates for a typed `:name` (docs/design.md §19 「絵文字ショートコード」「補完」): a row per
 * candidate, the emoji and `:name:`, under the `:` and kept inside the window by `placePopover`.
 *
 * Unlike `DefinitionPicker` it takes no keys: the textarea keeps the focus, and `useEmojiCompletion` handles
 * its keys. A mousedown on the list is `preventDefault`ed so a click does not blur the textarea.
 * While drawn it is registered as an attachment of the textarea, so outside-click receivers see a press on it
 * as a press on the textarea (docs/design.md §48).
 * Portaled to `document.body` and `position: fixed` like `DefinitionPicker`: the text boxes sit under
 * `overflow` clips and transformed virtualizer items.
 */
export function EmojiCompletionPopup({ textareaRef, anchor, value, listboxId, optionId, candidates, active, onSelect }: Props) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [placed, setPlaced] = useState<{ left: number; top: number; maxHeight: number } | null>(null);

  const place = useCallback(() => {
    const el = ref.current;
    const textarea = textareaRef.current;
    if (!el || !textarea) return;
    const box = textarea.getBoundingClientRect();
    const c = getCaretCoordinates(textarea, anchor);
    const top = box.top + c.top;
    const next = placePopover(
      // A caret has no width: `right` is `left` (only `align: 'end'` reads it).
      { left: box.left + c.left, right: box.left + c.left, top, bottom: top + c.height },
      { width: el.offsetWidth, height: el.scrollHeight + (el.offsetHeight - el.clientHeight) },
      { width: window.innerWidth, height: window.innerHeight },
    );
    setPlaced((prev) =>
      prev && prev.left === next.left && prev.top === next.top && prev.maxHeight === next.maxHeight
        ? prev
        : { left: next.left, top: next.top, maxHeight: next.maxHeight },
    );
  }, [textareaRef, anchor]);

  // Measured when the `:` moves, the text changes (wrapping) or the list's size does.
  useLayoutEffect(() => {
    place();
  }, [place, value, candidates]);

  // And when the window or a scroller moves, or the textarea is resized.
  useLayoutEffect(() => {
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    if (textareaRef.current) observer?.observe(textareaRef.current);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      observer?.disconnect();
    };
  }, [place, textareaRef]);

  // The selected row stays visible when the list scrolls (a short window).
  useLayoutEffect(() => {
    document.getElementById(optionId(active))?.scrollIntoView?.({ block: 'nearest' });
  }, [active, optionId]);

  // A press on the list counts as a press on the textarea for outside-click receivers (§48). A swapped
  // textarea blurs and closes the list (unmounts it) first, so the registration needs no re-run.
  useLayoutEffect(() => {
    const el = ref.current;
    const textarea = textareaRef.current;
    if (!el || !textarea) return;
    return registerPressAttachment(el, textarea);
  }, [textareaRef]);

  const style: CSSProperties = placed
    ? { left: placed.left, top: placed.top, maxHeight: placed.maxHeight }
    : { left: 0, top: 0, visibility: 'hidden' }; // measured at the origin first

  return createPortal(
    <div
      ref={ref}
      className={styles.popup}
      style={style}
      data-testid="emoji-completion"
      // Keeps the focus (and the selection) in the textarea.
      onMouseDown={(e) => e.preventDefault()}
    >
      <div role="listbox" id={listboxId} aria-label={t('emoji.label')}>
        {candidates.map((c, i) => (
          <div
            key={c.shortcode}
            id={optionId(i)}
            role="option"
            aria-selected={i === active}
            className={`${styles.row}${i === active ? ` ${styles.active}` : ''}`}
            onClick={() => onSelect(i)}
          >
            <span className={styles.emoji}>{c.emoji}</span>
            <span className={styles.name}>{`:${c.shortcode}:`}</span>
          </div>
        ))}
      </div>
    </div>,
    document.body,
  );
}

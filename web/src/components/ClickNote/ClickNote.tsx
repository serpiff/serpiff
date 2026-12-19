import { useEffect } from 'react';

import { useAppStore } from '../../store';
import { CLICK_NOTE_MOVE_PX, scrollMovesClick } from '../../lib/clickTrack';
import { AUTO_DISMISS_MS } from '../../lib/toasts';
import { HoverReasonTooltip } from '../DiffView/HoverTooltip';
import styles from './ClickNote.module.css';

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta']);

/**
 * The reason an identifier click could not show anything, drawn at the click point like the hover's
 * reason tooltip (docs/design.md §8 「出ない理由を見せる」 ピーク) — rendered once in `App.tsx`,
 * beside `ToastStack`. It goes when the pointer moves more than {@link CLICK_NOTE_MOVE_PX} away, on
 * any mousedown, any keydown that is not only a modifier, a scroll or wheel that moves the clicked
 * word (`scrollMovesClick`), window blur, and an `info` note after `AUTO_DISMISS_MS.info` (`danger`
 * stays). The text is also put into a permanently mounted live region (`role="status"`), which is
 * what screen readers hear; the drawn tooltip is `aria-hidden`.
 */
export function ClickNote() {
  const note = useAppStore((s) => s.clickNote);
  const nonce = note?.nonce ?? null;
  const tone = note?.tone ?? null;
  const px = note?.point.x ?? 0;
  const py = note?.point.y ?? 0;
  useEffect(() => {
    if (nonce === null) return;
    const dismiss = () => useAppStore.getState().dismissClickNote();
    const moved = (e: MouseEvent) => {
      if (Math.hypot(e.clientX - px, e.clientY - py) > CLICK_NOTE_MOVE_PX) dismiss();
    };
    const key = (e: KeyboardEvent) => {
      if (!MODIFIER_KEYS.has(e.key)) dismiss();
    };
    const scrolled = (e: Event) => {
      if (scrollMovesClick(e.target)) dismiss();
    };
    window.addEventListener('mousemove', moved);
    window.addEventListener('mousedown', dismiss, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('scroll', scrolled, true);
    window.addEventListener('wheel', scrolled, { capture: true, passive: true });
    window.addEventListener('blur', dismiss);
    const ms = tone === null ? null : AUTO_DISMISS_MS[tone];
    const timer = ms === null ? null : setTimeout(dismiss, ms);
    return () => {
      window.removeEventListener('mousemove', moved);
      window.removeEventListener('mousedown', dismiss, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', scrolled, true);
      window.removeEventListener('wheel', scrolled, true);
      window.removeEventListener('blur', dismiss);
      if (timer !== null) clearTimeout(timer);
    };
  }, [nonce, tone, px, py]);
  return (
    <>
      <div role="status" aria-live="polite" className={styles.live}>
        {note?.text ?? ''}
      </div>
      {note && <HoverReasonTooltip reason={{ text: note.text, busy: note.busy }} point={note.point} announced={false} danger={note.tone === 'danger'} />}
    </>
  );
}

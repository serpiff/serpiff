import { useEffect, useRef, useState } from 'react';

import { useT } from '../../i18n';
import { AUTO_DISMISS_MS, type Toast } from '../../lib/toasts';
import { useAppStore } from '../../store';
import { CloseButton } from '../IconButton/CloseButton';
import styles from './Toast.module.css';

function ToastItem({ toast }: { toast: Toast }) {
  const t = useT();
  const dismissToast = useAppStore((s) => s.dismissToast);
  // Drives the CSS "leaving" transition (opacity/translateY) before the
  // toast is actually removed from the store — removing it immediately on
  // timeout/click would unmount the node before any exit animation could
  // play at all.
  const [leaving, setLeaving] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // How much of the auto-dismiss duration is left — set once up front,
  // then reduced by whatever elapsed each time the timer is paused (on
  // hover) and resumed (on mouse-leave), so hovering repeatedly can't
  // reset the clock back to the full duration.
  const remainingRef = useRef<number | null>(AUTO_DISMISS_MS[toast.tone]);
  const startedAtRef = useRef(0);

  function startLeaveThenDismiss() {
    setLeaving(true);
    // Matches `.toastLeaving`'s transition duration below — long enough
    // for the fade/slide to actually be visible before the node's gone.
    setTimeout(() => dismissToast(toast.id), 200);
  }

  function schedule(ms: number | null) {
    // `null` means "never auto-dismiss" (currently: `danger` toasts) — no
    // timer to start, so the toast just sits there until the close button
    // is clicked.
    if (ms === null) return;
    startedAtRef.current = Date.now();
    timerRef.current = setTimeout(startLeaveThenDismiss, ms);
  }

  useEffect(() => {
    schedule(remainingRef.current);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
    // Runs once, on mount — `schedule`/`remainingRef` are effectively
    // constant for a `toast.id` that never changes across this component's
    // lifetime (a new toast is always a new `<ToastItem key={id}>` mount).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleMouseEnter() {
    if (!timerRef.current) return;
    clearTimeout(timerRef.current);
    timerRef.current = null;
    remainingRef.current = Math.max((remainingRef.current ?? 0) - (Date.now() - startedAtRef.current), 0);
  }

  function handleMouseLeave() {
    if (leaving) return;
    schedule(remainingRef.current);
  }

  const className = [styles.toast, toast.tone === 'danger' && styles.toastDanger, leaving && styles.toastLeaving]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={className} role="status" onMouseEnter={handleMouseEnter} onMouseLeave={handleMouseLeave}>
      <span className={styles.toastText}>{toast.textKey === undefined ? toast.text : t(toast.textKey)}</span>
      <CloseButton size={20} onClick={startLeaveThenDismiss} label={t('common.dismiss')} />
    </div>
  );
}

/**
 * A fixed bottom-right stack of transient toasts (`useAppStore`'s
 * `toasts`/`pushToast`/`dismissToast`) — rendered once in `App.tsx`,
 * alongside `HelpOverlay`. Self-contained, like that component: no props.
 */
export function ToastStack() {
  const toasts = useAppStore((s) => s.toasts);
  if (toasts.length === 0) return null;
  return (
    <div className={styles.stack}>
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} />
      ))}
    </div>
  );
}

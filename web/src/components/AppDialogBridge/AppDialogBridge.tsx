import { useCallback, useEffect, useRef, useState } from 'react';

import { useInputBlocked } from '../../lib/inputBlock';
import { answerAppDialog, fetchAppDialogs, isApp, listenAppDialogsChanged } from '../../lib/tauri';
import type { AppDialogButton, AppDialogItem } from '../../lib/tauri';
import { AppDialog } from '../AppDialog/AppDialog';

/**
 * Shows the dialogs the app raises (docs/design.md §48 「アプリ内の確認と知らせ」): the app keeps the queue
 * and only says that it changed, so this reads it at mount and on every `app-dialogs://changed`, shows the
 * first one and answers it through the app. A reloaded page reads the queue again and shows what is still
 * waiting. While the loading overlay covers the page (§7) nothing is shown, as with `CliErrorsDialog`; the
 * dialog comes up when it lifts. Mounted last but one in `main.tsx`, outside `ConsentGate`, before
 * `ConfirmDialog` (the front-most dialog is the last in the DOM, §48). Renders nothing in a browser.
 */
export function AppDialogBridge() {
  const [items, setItems] = useState<AppDialogItem[]>([]);
  const blocked = useInputBlocked();
  // Only the newest read counts: an older one that finishes late must not bring back an answered dialog.
  const reads = useRef(0);

  const refresh = useCallback(() => {
    const read = ++reads.current;
    fetchAppDialogs().then(
      (queue) => {
        if (read === reads.current) setItems(queue);
      },
      (err: unknown) => console.error('reading the app dialogs failed', err),
    );
  }, []);

  useEffect(() => {
    if (!isApp()) return;
    // Read only after the listener is registered: a change between the read and the registration would be
    // missed, and an update check waits for its answer (docs/design.md §48).
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void listenAppDialogsChanged(refresh).then((stop) => {
      if (cancelled) {
        stop();
        return;
      }
      unlisten = stop;
      refresh();
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [refresh]);

  const front = items[0];
  const answer = useCallback(
    (button: AppDialogButton) => {
      if (front === undefined) return;
      // A read that began before this answer may still be on its way with the dialog in it.
      reads.current++;
      // Out of the way at once; the app's change event brings the real queue.
      setItems((queue) => queue.filter((item) => item.id !== front.id));
      answerAppDialog(front.id, button).then(
        (taken) => {
          // Ignored by the app: what is shown is not what it has, so read it again.
          if (!taken) refresh();
        },
        (err: unknown) => {
          console.error('answering the app dialog failed', err);
          // Not delivered: the app still has it, so read it again rather than lose the dialog.
          refresh();
        },
      );
    },
    [front, refresh],
  );

  if (front === undefined || blocked) return null;
  return <AppDialog key={front.id} item={front} onAnswer={answer} />;
}

import { useEffect } from 'react';
import { createPortal } from 'react-dom';

import { useFiles, useSession } from '../../api/queries';
import { useT, type T } from '../../i18n';
import { useDiffSource } from '../../lib/diffSource';
import { setInputBlocked } from '../../lib/inputBlock';
import type { UpdaterOverlayState } from '../../lib/tauri';
import { useThemedSvgSrc } from '../../lib/themedSvg';
import { useAppStore } from '../../store';
import styles from './LoadingOverlay.module.css';

/** A caption: `text` is announced; `detail` (the update's `%`) is only drawn, so a screen reader
 * hears the stage change and not every percent. */
interface Caption {
  text: string;
  detail?: string;
}

/** The caption for a stage of the app's update; `%` is left out when the total size is unknown. */
function updaterCaption(state: UpdaterOverlayState, t: T): Caption {
  switch (state.phase) {
    case 'downloading':
      return state.percent === undefined
        ? { text: t('loading.downloadingUpdate') }
        : { text: t('loading.downloadingUpdate'), detail: t('loading.percent', { n: state.percent }) };
    case 'installing':
      return { text: t('loading.installingUpdate') };
    case 'relaunching':
      return { text: t('loading.relaunching') };
  }
}

/**
 * The one-line caption for what the window is waiting for, or `null` when it is waiting for
 * nothing (docs/design.md §7「セッションを開く間の表示」). It only mirrors state (and only in the Review mode), it decides
 * nothing: TanStack Query's own status for the selected session. The server's `opening` (a CLI
 * open request, `OpenBridge`) is not here: it does not stop the window (the header's
 * `OpeningIndicator`). The app's own update (`updaterState`, §17「更新の間の表示」) comes first of
 * all and shows even while Setup replaces the session. The session / files displays are for the Review mode
 * only (§7): in Develop they are `null`, though the reads go on (the id stays), so Review shows them at once when
 * switched to. `suppressFetching` is true while the Setup
 * screen replaces the session, so the queries behind it do not cover it.
 */
function useLoadingLabel(suppressFetching = false): Caption | null {
  const t = useT();
  const updater = useAppStore((s) => s.updaterState);
  const appMode = useAppStore((s) => s.appMode);
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  const { readOnly } = useDiffSource();
  // Nothing is asked for while Setup replaces the session.
  const id = suppressFetching ? undefined : (selectedSessionId ?? undefined);
  const sessionQuery = useSession(id);
  const filesQuery = useFiles(id);
  if (updater) return updaterCaption(updater, t);
  // Not in Develop: the reads go on above, and the Review mode shows them as soon as it is switched to.
  if (appMode !== 'review') return null;
  if (id === undefined) return null;
  // No data yet and a fetch under way. A failure drops out of this, so §7「セッション情報の取得の
  // 失敗」's screen (Retry / Close session) is what the reader sees then.
  if (sessionQuery.isLoading) return { text: t('common.loadingSession') };
  // Waiting for the files (a fetch under way, or its retry waiting for focus); a disabled query (Commits with no commit) is idle.
  // Only the Changes files, i.e. opening a session: each commit's files in Commits (`readOnly`) load
  // on every pick and are not worth blocking the window for.
  if (!readOnly && sessionQuery.data !== undefined && filesQuery.isPending && filesQuery.fetchStatus !== 'idle') return { text: t('loading.files') };
  return null;
}

/** Stops every key before the page's own listeners see it (the capture phase on `window` runs
 * first). `preventDefault` is not called: the native menu's ⌘Q / ⌘W never reach the page anyway,
 * and this leaves the keys' default actions (Tab and the like) alone, since `inert` already keeps
 * focus off the page. */
function swallowKey(e: KeyboardEvent): void {
  e.stopImmediatePropagation();
}

/**
 * The display itself: a dark scrim over the whole window with the breathing snake and one
 * line (docs/design.md §7「セッションを開く間の表示」). While it is up nothing underneath
 * can be used: everything else in `<body>` is `inert`, the window's key listeners (single keys,
 * ⌘F, Ctrl+`) never see a key, and the app menu's accelerators are dropped (`lib/inputBlock.ts`).
 * The terminal (§27) is under the scrim too. It fades in after 0.2s (a CSS delay, no timer) so a
 * quick load never flashes it; the input block starts at once.
 */
function OverlayView({ caption }: { caption: Caption | null }) {
  const active = caption !== null;
  // The scrim is dark in both themes, so the snake is always drawn with the dark theme's colours.
  const src = useThemedSvgSrc('/favicon.svg', 'dark');

  useEffect(() => {
    if (!active) return;
    setInputBlocked(true);
    window.addEventListener('keydown', swallowKey, true);
    window.addEventListener('keyup', swallowKey, true);
    return () => {
      window.removeEventListener('keydown', swallowKey, true);
      window.removeEventListener('keyup', swallowKey, true);
      setInputBlocked(false);
    };
  }, [active]);

  useEffect(() => {
    if (!active) return;
    // Everything on the page except the overlay's own portal, and nothing that was inert already.
    const covered = [...document.body.children].filter(
      (el): el is HTMLElement => el instanceof HTMLElement && !el.hasAttribute('data-loading-overlay') && !el.hasAttribute('inert'),
    );
    // Setting `inert` drops focus from the page (the in-app terminal, say):
    // remember it and give it back when the overlay goes.
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    for (const el of covered) el.setAttribute('inert', '');
    return () => {
      for (const el of covered) el.removeAttribute('inert');
      if (focused && focused.isConnected && !focused.closest('[inert]')) focused.focus();
    };
  }, [active]);

  if (!active) return null;
  return createPortal(
    <div className={styles.overlay} data-loading-overlay="" role="status" aria-live="polite">
      <img
        src={src ?? '/favicon.svg'}
        alt=""
        width={64}
        height={64}
        className={styles.snake}
        style={src ? undefined : { visibility: 'hidden' }}
      />
      <p className={styles.caption}>
        {caption.text}
        {caption.detail !== undefined && <span aria-hidden="true">{caption.detail}</span>}
      </p>
    </div>,
    document.body,
  );
}

/** The loading display inside `App`: the caption comes from the store and the queries above. */
export function LoadingOverlay({ suppressFetching = false }: { suppressFetching?: boolean }) {
  return <OverlayView caption={useLoadingLabel(suppressFetching)} />;
}

/**
 * Only the app's update (docs/design.md §17「更新の間の表示」), with no query: `ConsentGate` draws
 * it in the branches where `App` (and so `LoadingOverlay`) is not mounted (the consent screen, the
 * first-run guide, loading, load failure), where no other query may start (§22).
 */
export function UpdateOverlay() {
  const t = useT();
  const updater = useAppStore((s) => s.updaterState);
  return <OverlayView caption={updater ? updaterCaption(updater, t) : null} />;
}

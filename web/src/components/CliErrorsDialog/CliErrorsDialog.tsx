import { useEffect, useRef } from 'react';

import { ApiError, apiGet } from '../../api/client';
import type { CliErrorsResponse } from '../../api/types';
import { isRemoteForbidden } from '../../lib/remoteAccess';
import { useT } from '../../i18n';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { useCan } from '../../lib/useCan';
import { Dialog } from '../Dialog/Dialog';
import styles from './CliErrorsDialog.module.css';

const BODY_ID = 'cli-errors-dialog-body';

/** The window event the app dispatches after queueing a `serp` failure (crates/app). */
export const CLI_ERRORS_EVENT = 'serpiff:cli-errors';

/** Takes the queued failures from `GET /api/cli-errors` into the store. A
 * failure of any kind (404 under `serpiffd serve`, a network error) is ignored. */
async function fetchCliErrors(): Promise<void> {
  try {
    const { errors } = await apiGet<CliErrorsResponse>('/api/cli-errors');
    useAppStore.getState().addCliErrors(errors);
  } catch (e) {
    // 404 is `serpiffd serve` (no window): nothing to show, silently.
    if (!(e instanceof ApiError && (e.status === 404 || isRemoteForbidden(e)))) console.warn('GET /api/cli-errors failed', e);
  }
}

/**
 * The dialog for `serp ... --open` failures (docs/design.md §32 "`--open` の
 * 失敗をアプリに出す"). Fetches the queue once at mount (the page loads after
 * the token is captured, so this is "at startup") and whenever the app
 * dispatches `serpiff:cli-errors`; open while the store holds any. Failures
 * arriving while it is open are appended. Close (button, ✕, Esc, backdrop)
 * clears them.
 */
export function CliErrorsDialog() {
  const t = useT();
  const errors = useAppStore((s) => s.cliErrors);
  const clear = useAppStore((s) => s.clearCliErrors);
  const open = errors.length > 0;
  const closeRef = useRef<HTMLButtonElement>(null);

  // Not from outside (§94): the CLI's failures are the Mac's, and the route is not served. Not on the Review-only page either (§107): taking the queue empties it for the app window.
  const canCliErrors = useCan('cliErrors');
  useEffect(() => {
    if (!canCliErrors) return;
    void fetchCliErrors();
    const onEvent = () => void fetchCliErrors();
    window.addEventListener(CLI_ERRORS_EVENT, onEvent);
    return () => window.removeEventListener(CLI_ERRORS_EVENT, onEvent);
  }, [canCliErrors]);

  if (!open) return null;

  // Under `LoadingOverlay` the focus move waits (`Dialog`), and a dialog above this one is covered
  // for as well (§7「重なったダイアログのキーとフォーカス」).
  return (
    <Dialog
      title={t('cliErrors.title')}
      size="sm"
      role="alertdialog"
      describedBy={BODY_ID}
      initialFocus={closeRef}
      // Close is focused first; Tab goes round the ✕ and Close.
      tabSelector="button:not([disabled])"
      onClose={clear}
    >
      <div id={BODY_ID}>
        {errors.map((error, i) => (
          <div key={i} className={styles.entry}>
            <div className={styles.target}>{error.target}</div>
            <div className={styles.message}>{error.message}</div>
          </div>
        ))}
      </div>
      <ButtonRow className={styles.actions}>
        <Button onClick={clear} ref={closeRef}>
          {t('common.close')}
        </Button>
      </ButtonRow>
    </Dialog>
  );
}

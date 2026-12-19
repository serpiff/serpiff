// The two small parts the Details panel's sections share for writes that run in the background (Issue #1247,
// docs/design.md §54 「送ったら閉じる」): the failure line above a section's rows (`Retry`, the scope row for a
// missing token scope, what GitHub left out), and the hidden live region that reads out a change on its way. Used by
// `DetailsSections` and `ReviewersPanel`; the state is in `lib/detailsWrites.ts`.

import { useT } from '../../i18n';
import { isNotificationsScopeError, isProjectScopeError, scopeTokenSource } from '../../lib/details';
import { sectionFailureText } from '../../lib/detailsWrites';
import type { SectionFailure, WriteSection } from '../../lib/detailsWrites';
import { Button } from '../Button/Button';
import { ScopeNotice } from './ScopeNotice';
import styles from './DetailsSections.module.css';

interface Props {
  failure: SectionFailure | undefined;
  section: WriteSection;
  /** Called when `Retry` is pressed, before the write goes again: the button goes with the line, so the focus is moved first. */
  onRetry: () => void;
  scope?: 'project' | 'notifications';
  /** The section already shows the scope line (a read found the scope missing). */
  scopeShown?: boolean;
}

export function SectionFailureLine({ failure, section, onRetry, scope = 'project', scopeShown = false }: Props) {
  const t = useT();
  if (!failure) return null;
  if (failure.kind === 'notAdded') {
    return (
      <div className={styles.lineWarn} role="status">
        {sectionFailureText(failure, t, section)}
      </div>
    );
  }
  const isScopeError = scope === 'notifications' ? isNotificationsScopeError : isProjectScopeError;
  if (isScopeError(failure.err)) {
    return scopeShown ? null : <ScopeNotice scope={scope} mode="change" tokenSource={scopeTokenSource(failure.err)} />;
  }
  return (
    <div className={styles.lineError} role="alert">
      <span>{sectionFailureText(failure, t, section)}</span>
      {failure.retry && (
        <Button
          variant="link"
          tone="accent"
          size="sm"
          className={styles.retry}
          onClick={() => {
            onRetry();
            failure.retry?.();
          }}
        >
          {t('common.retry')}
        </Button>
      )}
    </div>
  );
}

/** The reading-out of a section's changes on their way: a live region that is always there (so the change is announced), not drawn.
 * `text` is what the section says (Reviewers: Requesting…, Lock: Locking…); the default is Saving…. */
export function SendingStatus({ sending, text }: { sending: boolean; text?: string }) {
  const t = useT();
  return (
    <div className={styles.srOnly} role="status">
      {sending ? (text ?? t('sidebar.details.saving')) : ''}
    </div>
  );
}

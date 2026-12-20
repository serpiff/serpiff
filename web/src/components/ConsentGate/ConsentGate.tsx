import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { ApiError } from '../../api/client';
import { consentKey, consentQueryOptions, isConsentRequired, isStaleVersion, postConsent, withdrawConsent } from '../../api/consent';
import type { ConsentStatus } from '../../api/consent';
import { keys } from '../../api/queries';
import { onboardingKey, onboardingQueryOptions } from '../../api/onboarding';
import type { OnboardingStatus } from '../../api/onboarding';
import { useT } from '../../i18n';
import { CONSENT_CHANGED_KEY } from '../../lib/consentSync';
import { legalVersion } from '../../lib/legal';
import { isRemoteMode } from '../../lib/remoteAccess';
import { focusSelf, isApp, quitApp } from '../../lib/tauri';
import { useWindowRoleKnown } from '../../lib/useWindowRoleKnown';
import { useAppStore } from '../../store';
import { RemoteConsentNotice } from '../RemoteGate/RemoteConsentNotice';
import { UpdateOverlay } from '../LoadingOverlay/LoadingOverlay';
import { Button } from '../Button/Button';
import { Onboarding } from '../Onboarding/Onboarding';
import { ConsentOtherWindowNotice } from './ConsentOtherWindowNotice';
import { ConsentScreen } from './ConsentScreen';
import { QuitConfirmDialog } from './QuitConfirmDialog';

/**
 * Wraps the whole app (docs/design.md §22 「使用許諾契約書とプライバシーポリシーへの同意」 「止め方」):
 * reads `GET /api/consent` and `GET /api/onboarding` first and, while consent is required or the
 * first-run guide is not finished, draws only the consent screen or the guide, so no other query
 * or SSE connection starts (but `GET /api/language`, read by `LanguageBridge` above the gate, §44). The children are not mounted until then. Those branches (and loading
 * and the load failure) carry `UpdateOverlay` too, since `App`'s `LoadingOverlay` is not there to
 * cover the window while the app updates itself (§17「更新の間の表示」); `App` has its own.
 *
 * The guide (`Onboarding`, 「初回起動の案内」) is drawn here, not in front of this component,
 * because it needs everything this one owns: the agreement's request and its 409 / version
 * handling, the `consent_required` fall-back and the dropping of other queries. Its ② is the same
 * form as the stand-alone consent screen (a version bump), through the same controls.
 *
 * Any request answered `403 consent_required` (the state changed elsewhere) puts the screen back:
 * the children unmount (their queries and event streams stop) and every other cached query goes.
 */
export function ConsentGate({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const t = useT();
  const query = useQuery(consentQueryOptions());
  const onboardingQuery = useQuery(onboardingQueryOptions());
  const roleKnown = useWindowRoleKnown();
  const fixedMode = useAppStore((s) => s.fixedMode);
  const [stale, setStale] = useState(false);
  // Bumped when the documents changed under the screen, so both boxes start cleared again.
  const [round, setRound] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [declined, setDeclined] = useState(false);
  // The recorded agreement was withdrawn by `同意しない` on this screen (so ② is not rebuilt under the pressed button).
  const [withdrawn, setWithdrawn] = useState(false);
  // The app asks before quitting on `同意しない` (docs/design.md §22): the button that was pressed
  // (where the focus returns to), the screen it belongs to, and whether the quit is under way.
  const [quitAsk, setQuitAsk] = useState<{ trigger: HTMLElement; scope: string; quitting: boolean } | null>(null);

  useEffect(() => {
    function back(failure: unknown) {
      if (!isConsentRequired(failure)) return;
      const current = qc.getQueryData<ConsentStatus>(consentKey);
      if (current === undefined || current.required) return;
      qc.setQueryData<ConsentStatus>(consentKey, { ...current, required: true });
      // The real state (versions, last record) replaces the guess above.
      void qc.invalidateQueries({ queryKey: consentKey });
    }
    const unsubscribeQueries = qc.getQueryCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'error') back(event.action.error);
    });
    const unsubscribeMutations = qc.getMutationCache().subscribe((event) => {
      if (event.type === 'updated' && event.action.type === 'error') back(event.action.error);
    });
    return () => {
      unsubscribeQueries();
      unsubscribeMutations();
    };
  }, [qc]);

  // Another window (tab) changed the consent or finished the guide (docs/design.md §89): read both again.
  useEffect(() => {
    function onStorage(e: StorageEvent) {
      if (e.key !== CONSENT_CHANGED_KEY) return;
      void qc.invalidateQueries({ queryKey: consentKey });
      void qc.invalidateQueries({ queryKey: onboardingKey });
    }
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [qc]);

  // Once the screen is up (so no observer is left to rebuild them), everything else was read
  // under the old state: stop it and drop it.
  const required = query.data?.required === true;
  useEffect(() => {
    if (!required) return;
    // The language's query stays: it is read outside the gate (`LanguageBridge`, docs/design.md §44).
    const other = (q: { queryKey: readonly unknown[] }) => q.queryKey[0] !== consentKey[0] && q.queryKey[0] !== onboardingKey[0] && q.queryKey[0] !== keys.language()[0];
    void qc.cancelQueries({ predicate: other });
    qc.removeQueries({ predicate: other });
  }, [qc, required]);

  // A start that holds the windows (the login item, or `serp` with SERPIFF_START_HIDDEN=1) must not leave the agreement
  // hidden (docs/design.md §17 「ログイン時の起動」): while consent is required, bring this window forward, once per page
  // load. That covers the consent screen, the guide from ① on, and the guide's loading / failure view (the page is
  // loaded, so the window is not blank, and a failure is worth showing). Not once consent is done (a guide alone), not
  // in a browser, not in the Develop window (it draws the notice), not for a phone, and not before the role is known.
  // Once only: a withdrawal elsewhere while running is no reason to take the front of a closed or minimized window.
  const drawsConsentForm = required && isApp() && roleKnown && fixedMode !== 'develop' && !isRemoteMode();
  const focused = useRef(false);
  useEffect(() => {
    if (!drawsConsentForm || focused.current) return;
    focused.current = true;
    focusSelf();
  }, [drawsConsentForm]);

  const accept = useMutation({
    // The versions of the texts on the screen (the bundled `legal/*.md`).
    mutationFn: () => postConsent({ eula_version: legalVersion('eula'), privacy_version: legalVersion('privacy') }),
    onMutate: () => {
      setStale(false);
      setError(null);
      setDeclined(false);
      setWithdrawn(false);
    },
    onSuccess: (status) => {
      qc.setQueryData(consentKey, status);
      // The first agreement moves the guide on (the server's `step` is now `setup`): keep the cache in step.
      const current = qc.getQueryData<OnboardingStatus>(onboardingKey);
      if (current?.required) qc.setQueryData<OnboardingStatus>(onboardingKey, { required: true, step: 'setup' });
    },
    onError: (e) => {
      if (isStaleVersion(e)) {
        // Read the state again and draw the screen again.
        setStale(true);
        setRound((n) => n + 1);
        void qc.invalidateQueries({ queryKey: consentKey });
      } else {
        setError(e instanceof ApiError ? t('consent.error.record', { message: e.message }) : t('consent.error.recordPlain'));
      }
    },
  });

  // `同意しない` on an agreement that is already recorded (the guide's ② reached again) undoes it
  // at once, in a browser and in the app (docs/design.md §22); only then does the browser say
  // "declined" or the app ask whether to quit.
  const withdraw = useMutation({
    mutationFn: withdrawConsent,
    onMutate: () => setError(null),
    onError: (e) =>
      setError(
        e instanceof ApiError ? t('consent.error.withdraw', { message: e.message }) : t('consent.error.withdrawPlain'),
      ),
  });

  // The question belongs to the screen it was opened on: when the app is drawn instead, or the
  // screen is rebuilt (its key changes), it goes (derived while rendering, not in an effect).
  const showsApp = query.data !== undefined && onboardingQuery.data !== undefined && !query.data.required && !onboardingQuery.data.required;
  // Read from the cache, which `setQueryData` updates at once (the observer's result follows a tick
  // later): the question opened right after a withdrawal must not look dropped meanwhile.
  const latest = qc.getQueryData<ConsentStatus>(consentKey) ?? query.data;
  const scopeOf = (s: ConsentStatus) => `${s.eula_version}-${s.privacy_version}-${round}-${s.required}`;
  const scope = showsApp || latest === undefined ? 'app' : scopeOf(latest);
  // The Develop window of the app shows no consent screen (§89): a question left from before it was fixed must not come back
  // over the screen when it is not fixed again.
  if (quitAsk !== null && (quitAsk.scope !== scope || (isApp() && fixedMode === 'develop'))) setQuitAsk(null);

  if (query.data === undefined || onboardingQuery.data === undefined) {
    const failed = query.isError ? query : onboardingQuery.isError ? onboardingQuery : null;
    if (failed !== null) {
      return (
        <>
          <div role="alert" style={{ padding: 24 }}>
            <p>
              {failed.error instanceof Error
                ? t('consent.error.load', { message: failed.error.message })
                : t('consent.error.loadPlain')}
            </p>
            <Button
              onClick={() => {
                void query.refetch();
                void onboardingQuery.refetch();
              }}
            >
              {t('consent.retry')}
            </Button>
          </div>
          <UpdateOverlay />
        </>
      );
    }
    // Every branch draws the overlay second in a fragment, so a change of branch mid-update keeps
    // the same element instead of mounting a new one (and fading it in again).
    return (
      <>
        {null}
        <UpdateOverlay />
      </>
    );
  }
  if (!query.data.required && !onboardingQuery.data.required) return <>{children}</>;
  // A phone cannot agree (`POST /api/consent` is not served to it): it says to do it on the Mac (docs/design.md §91).
  if (isRemoteMode()) return <RemoteConsentNotice onReload={() => void query.refetch()} />;

  // The texts (and the versions POSTed) are the bundled ones: when the server's differ, no
  // press can succeed. Loaded once by a button, never automatically (no reload loop).
  const outdated = query.data.eula_version !== legalVersion('eula') || query.data.privacy_version !== legalVersion('privacy');
  // The app has two windows and this is the Develop one: the screen is in the Review window (§89). Nothing is drawn until
  // the app has said which window this is (a Develop window would show the screen for a moment).
  if (isApp()) {
    if (!roleKnown) {
      return (
        <>
          {null}
          <UpdateOverlay />
        </>
      );
    }
    if (fixedMode === 'develop') {
      return (
        <>
          <ConsentOtherWindowNotice kind={onboardingQuery.data.required ? 'onboarding' : 'consent'} />
          <UpdateOverlay />
        </>
      );
    }
  }
  const onReload = () => window.location.reload();
  // The agreement to the current versions is recorded (the guide's ② reached again).
  const recorded = !query.data.required;
  const quit = () => {
    if (quitAsk === null || quitAsk.quitting) return;
    setQuitAsk({ ...quitAsk, quitting: true });
    // Quit; if the command fails, say so like in a browser.
    void quitApp().then((done) => {
      // On success the app is going away: the dialog stays (and stays disabled) until then.
      if (done) return;
      setQuitAsk(null);
      setDeclined(true);
    });
  };
  const onDecline = (trigger: HTMLElement) => {
    const proceed = (status: ConsentStatus) => {
      // `scope` of the screen after the withdrawal: the question belongs to that one.
      if (isApp()) setQuitAsk({ trigger, scope: scopeOf(status), quitting: false });
      else setDeclined(true);
    };
    if (!recorded) {
      proceed(query.data);
      return;
    }
    withdraw.mutate(undefined, {
      onSuccess: (status) => {
        // Only when it was withdrawn (a closed entrance answers `required: false`).
        if (status.required) setWithdrawn(true);
        qc.setQueryData(consentKey, status);
        proceed(status);
      },
    });
  };
  const quitDialog =
    quitAsk !== null ? (
      <QuitConfirmDialog
        returnFocusTo={quitAsk.trigger}
        busy={quitAsk.quitting}
        onCancel={() => setQuitAsk(null)}
        onQuit={quit}
      />
    ) : null;

  if (onboardingQuery.data.required) {
    return (
      <>
        <>
          <Onboarding
            onboarding={onboardingQuery.data}
            consent={query.data}
            controls={{
              round,
              busy: accept.isPending || withdraw.isPending,
              error,
              stale,
              declined,
              withdrawn,
              outdated,
              onReload,
              onClearMessages: () => {
                setError(null);
                setStale(false);
                setDeclined(false);
                setWithdrawn(false);
              },
              onAccept: (onDone) => accept.mutate(undefined, { onSuccess: onDone }),
              onDecline,
            }}
          />
          {quitDialog}
        </>
        <UpdateOverlay />
      </>
    );
  }

  return (
    <>
      <>
        <ConsentScreen
          // A new document set starts with both boxes cleared.
          key={scope}
          status={query.data}
          busy={accept.isPending || withdraw.isPending}
          error={error}
          stale={stale}
          declined={declined}
          outdated={outdated}
          onReload={onReload}
          onAccept={() => accept.mutate()}
          onDecline={onDecline}
        />
        {quitDialog}
      </>
      <UpdateOverlay />
    </>
  );
}

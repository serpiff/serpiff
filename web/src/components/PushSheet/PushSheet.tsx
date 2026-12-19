// The phone's notification sheet (docs/design.md §97 「画面」): the switch that subscribes this device to Web Push, the four triggers,
// and a test notification. Opened from the "…" menu over remote access (`pushSheetOpen`, drawn by `PushSheetHost`).

import { useEffect, useEffectEvent, useState } from 'react';

import { ApiError } from '../../api/client';
import { DEFAULT_PUSH_KINDS, deletePush, getPushState, postPushTest, putPush, PUSH_KINDS } from '../../api/remote';
import type { PushKind, PushKinds, PushState } from '../../api/remote';
import { useT } from '../../i18n';
import { realPushBrowser } from '../../lib/pushBrowser';
import type { PushBrowser } from '../../lib/pushBrowser';
import { isGoneError, isGoneTestError, pushBlock, reconcileAction, subscriptionBody, testFailureText } from '../../lib/webPush';
import type { PushBlock } from '../../lib/webPush';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import { Checkbox } from '../Field/Checkbox';
import styles from './PushSheet.module.css';

interface Props {
  onClose: () => void;
  /** The browser's side; Storybook and tests pass a fake. */
  browser?: PushBrowser;
}

type Ready = { phase: 'ready'; on: boolean; kinds: PushKinds; vapid: string };
type Load = { phase: 'loading' } | { phase: 'failed'; message: string } | Ready;

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The delivery service dropped the subscription (404 / 410): the browser's copy goes too, or `getSubscription()` goes on returning it
 * (iOS) and the next open would put it back (docs/design.md §97). A failure to unsubscribe is ignored. */
async function discardBrowserSubscription(browser: PushBrowser): Promise<void> {
  const sub = await browser.getSubscription().catch(() => null);
  if (sub !== null) await sub.unsubscribe().catch(() => false);
}

export function PushSheet({ onClose, browser = realPushBrowser }: Props) {
  const t = useT();
  const [load, setLoad] = useState<Load>({ phase: 'loading' });
  const [permission, setPermission] = useState<NotificationPermission | undefined>(() => browser.capabilities().permission);
  // Held while a request is out (the switch, a trigger, the test): the controls cannot be pressed meanwhile, so the requests go one at a time.
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The subscription was dropped by the delivery service (404 / 410): shown until the switch is turned on again.
  const [expired, setExpired] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const caps = { ...browser.capabilities(), permission };
  const block: PushBlock | null = pushBlock(caps);

  // Reads the current `t` without making the reconcile effect depend on it: a language change must not run the reconcile again.
  const saveFailedText = useEffectEvent((e: unknown) => t('push.saveFailed', { message: errorMessage(e) }));

  // On open: the server's state, and the browser's subscription as the truth (a subscription the server lacks is put again, one
  // the browser lacks is deleted from the server). A failure of that does not close the sheet: the server's state is shown with the error.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      let state: PushState;
      try {
        state = await getPushState();
      } catch (e) {
        if (!cancelled) setLoad({ phase: 'failed', message: errorMessage(e) });
        return;
      }
      let { subscribed, kinds } = state;
      let problem: string | null = null;
      let gone = false;
      const current = pushBlock(browser.capabilities());
      try {
        if (current === 'denied') {
          // A refused permission cannot deliver: what the server kept is removed.
          if (subscribed) {
            await deletePush();
            subscribed = false;
            kinds = DEFAULT_PUSH_KINDS;
          }
        } else if (current === null) {
          const sub = await browser.getSubscription();
          const action = reconcileAction(sub !== null, state.subscribed, state.error);
          if (action === 'put' && sub !== null) {
            const body = subscriptionBody(sub.toJSON());
            if (body !== null) {
              const put = await putPush(body);
              ({ subscribed, kinds } = put);
            }
          } else if (action === 'expired' && sub !== null) {
            await discardBrowserSubscription(browser);
            gone = true;
          } else if (action === 'delete') {
            await deletePush();
            subscribed = false;
            kinds = DEFAULT_PUSH_KINDS;
          }
        }
      } catch (e) {
        problem = saveFailedText(e);
      }
      if (cancelled) return;
      setLoad({ phase: 'ready', on: subscribed, kinds, vapid: state.vapid_public_key });
      setExpired(gone);
      if (problem !== null) setError(problem);
    })();
    return () => {
      cancelled = true;
    };
  }, [browser]);

  async function turnOn(ready: Ready) {
    setBusy(true);
    setError(null);
    setTestResult(null);
    setExpired(false);
    let sub: Awaited<ReturnType<PushBrowser['subscribe']>> | null = null;
    try {
      const result = await browser.requestPermission();
      setPermission(result);
      if (result !== 'granted') return;
      // An old subscription goes first: `subscribe` would hand a dead one back as it is.
      await discardBrowserSubscription(browser);
      sub = await browser.subscribe(ready.vapid);
      const body = subscriptionBody(sub.toJSON());
      if (body === null) throw new Error('the subscription has no keys');
      const state = await putPush(body);
      setLoad({ ...ready, on: true, kinds: state.kinds });
    } catch (e) {
      // Not left half done: the next open would have to put it right.
      if (sub !== null) await sub.unsubscribe().catch(() => false);
      setError(t('push.subscribeFailed', { message: errorMessage(e) }));
    } finally {
      setBusy(false);
    }
  }

  async function turnOff(ready: Ready) {
    setBusy(true);
    setError(null);
    setTestResult(null);
    try {
      const sub = await browser.getSubscription();
      if (sub !== null) await sub.unsubscribe();
      await deletePush();
      setLoad({ ...ready, on: false });
    } catch (e) {
      setError(t('push.saveFailed', { message: errorMessage(e) }));
    } finally {
      setBusy(false);
    }
  }

  async function changeKind(ready: Ready, kind: PushKind, value: boolean) {
    setBusy(true);
    setError(null);
    setLoad({ ...ready, kinds: { ...ready.kinds, [kind]: value } });
    try {
      const state = await putPush(null, { ...ready.kinds, [kind]: value });
      setLoad({ ...ready, on: state.subscribed, kinds: state.kinds });
    } catch (e) {
      // Not put back from what this sheet remembers (it may be stale): the server says what is saved.
      const notSubscribed = e instanceof ApiError && e.code === 'not_subscribed';
      setError(notSubscribed ? t('push.notSubscribed') : t('push.saveFailed', { message: errorMessage(e) }));
      try {
        const state = await getPushState();
        setLoad({ ...ready, on: state.subscribed, kinds: state.kinds });
        if (!state.subscribed && isGoneError(state.error)) {
          await discardBrowserSubscription(browser);
          setError(null);
          setExpired(true);
        }
      } catch {
        setLoad(notSubscribed ? { ...ready, on: false } : ready);
      }
    } finally {
      setBusy(false);
    }
  }

  async function sendTest(ready: Ready) {
    setBusy(true);
    setTestResult({ ok: true, text: t('push.test.sending') });
    try {
      const result = await postPushTest();
      setTestResult({ ok: true, text: t('push.test.ok', { status: result.status }) });
    } catch (e) {
      let gone = isGoneTestError(e);
      let off = gone;
      if (!gone && e instanceof ApiError && e.code === 'not_subscribed') {
        // The server dropped it meanwhile: its state says why.
        off = true;
        try {
          gone = isGoneError((await getPushState()).error);
        } catch {
          // Not known: the plain "no longer subscribed".
        }
      }
      if (gone) {
        // The delivery service no longer knows it: the browser's subscription goes too, and the switch is off.
        await discardBrowserSubscription(browser);
        setTestResult(null);
        setExpired(true);
      } else {
        setTestResult({ ok: false, text: testFailureText(e, t) });
      }
      if (off) setLoad({ ...ready, on: false });
    } finally {
      setBusy(false);
    }
  }

  const ready = load.phase === 'ready' ? load : null;
  const on = ready?.on === true;

  return (
    <Dialog title={t('push.title')} className={styles.sheet} size="sm" busy={busy} onClose={onClose}>
      <div className={styles.body}>
        {load.phase === 'failed' && (
          <div className={styles.error} role="alert">
            {t('push.loadFailed', { message: load.message })}
          </div>
        )}
        {block === 'needsHomeScreen' ? (
          <div className={styles.note} role="note">
            {t('push.needsHomeScreen')}
          </div>
        ) : block === 'unsupported' ? (
          <div className={styles.note} role="note">
            {t('push.unsupported')}
          </div>
        ) : block === 'denied' ? (
          <div className={styles.error} role="alert">
            {t('push.denied')}
          </div>
        ) : (
          <label className={styles.switchRow}>
            <span>{t('push.switch')}</span>
            <input
              type="checkbox"
              role="switch"
              className={styles.switch}
              checked={on}
              disabled={ready === null || busy}
              onChange={(e) => {
                if (ready === null) return;
                void (e.target.checked ? turnOn(ready) : turnOff(ready));
              }}
            />
          </label>
        )}

        {expired && block === null && (
          <div className={styles.error} role="alert">
            {t('push.expired')}
          </div>
        )}

        {block === null && (
          <>
            <div className={styles.kinds}>
              {PUSH_KINDS.map((kind) => (
                <Checkbox
                  key={kind}
                  label={t(`push.kind.${kind}`)}
                  checked={ready?.kinds[kind] ?? false}
                  disabled={!on || busy}
                  onChange={(e) => ready !== null && void changeKind(ready, kind, e.target.checked)}
                />
              ))}
            </div>
            <div className={styles.hint}>{t('push.ownActions')}</div>
            <Button disabled={!on || busy} onClick={() => ready !== null && void sendTest(ready)}>
              {t('push.test')}
            </Button>
            {testResult !== null && (
              <div className={testResult.ok ? styles.hint : styles.error} role="status">
                {testResult.text}
              </div>
            )}
          </>
        )}
        {error !== null && (
          <div className={styles.error} role="alert">
            {error}
          </div>
        )}
      </div>
    </Dialog>
  );
}

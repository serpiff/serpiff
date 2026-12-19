// The phone's screen before it is paired (docs/design.md §91 「認証」): a code from the Mac, a name for the
// device, and the device token the server answers with. Drawn by `RemoteGate` instead of the app, in remote mode
// with no token (first visit, or after a 401). Laid out for a phone: one centered column, large fields.
//
// Its own `<input>`s, not `TextInput` (§52): that one is 13px, and iOS zooms the page in on a field below 16px.

import { useEffect, useId, useState } from 'react';
import type { FormEvent } from 'react';

import { ApiError } from '../../api/client';
import { postPair } from '../../api/remote';
import { setRemoteToken } from '../../api/token';
import { useT } from '../../i18n';
import {
  PAIRING_CODE_LENGTH,
  defaultDeviceName,
  formatPairingCode,
  normalizePairingCode,
  pairingFailure,
} from '../../lib/remoteAccess';
import type { PairingFailure } from '../../lib/remoteAccess';
import { isIosTab } from '../../lib/pwa';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import styles from './PairingScreen.module.css';

interface Props {
  /** The code from the QR's `#code=…` (already normalized), `null` when the page was opened without one. */
  initialCode?: string | null;
  /** Opened in an iOS browser tab (not from the Home Screen): the token saved here would not reach the Home Screen app. */
  iosTab?: boolean;
  /** What the device name field starts with. */
  defaultName?: string;
  /** The language of the screen. Default: the browser's (the server's cannot be read before pairing). */
  language?: 'en' | 'ja';
  /** Called with the device token once paired. Default: keep it (`setRemoteToken`), which brings the app up. */
  onPaired?: (token: string) => void;
}

const ERROR_KEYS = {
  invalid_code: 'remote.pair.error.invalidCode',
  consent_required: 'remote.pair.error.consentRequired',
  forbidden: 'remote.pair.error.forbidden',
  network: 'remote.pair.error.network',
} as const;

export function PairingScreen({
  initialCode = null,
  iosTab = isIosTab(),
  defaultName = defaultDeviceName(),
  language = navigator.language.toLowerCase().startsWith('ja') ? 'ja' : 'en',
  onPaired = setRemoteToken,
}: Props) {
  const t = useT();
  const setLanguage = useAppStore((s) => s.setLanguage);
  const codeId = useId();
  const nameId = useId();
  const [code, setCode] = useState(initialCode ?? '');
  const [name, setName] = useState(defaultName);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<{ kind: PairingFailure; message: string } | null>(null);
  // The iOS tab's way round the explanation ("pair in this tab instead"), for a person who does not use the Home Screen.
  const [pairHere, setPairHere] = useState(false);

  // No token yet, so `/api/language` cannot be read (`LanguageBridge` sits behind the gate): the browser's own language
  // decides until the app is up and takes the server's.
  useEffect(() => {
    setLanguage(language);
  }, [setLanguage, language]);

  const normalized = normalizePairingCode(code);
  const canSubmit = normalized.length === PAIRING_CODE_LENGTH && !pending;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setPending(true);
    setFailure(null);
    try {
      const { token } = await postPair(normalized, name.trim());
      onPaired(token);
    } catch (err) {
      const kind = err instanceof ApiError ? pairingFailure(err) : 'other';
      setFailure({ kind, message: err instanceof Error ? err.message : '' });
      setPending(false);
    }
  }

  // iOS browser tab with a code from the QR: explain, and show the code to type later (docs/design.md §91 「認証」).
  if (iosTab && initialCode !== null && !pairHere) {
    return (
      <main className={styles.screen} data-testid="pairing-screen">
        <div className={styles.column}>
          <h1 className={styles.title}>{t('remote.pair.ios.title')}</h1>
          <p className={styles.text}>{t('remote.pair.ios.body')}</p>
          <ol className={styles.steps}>
            <li>{t('remote.pair.ios.step1')}</li>
            <li>{t('remote.pair.ios.step2')}</li>
            <li>{t('remote.pair.ios.step3')}</li>
          </ol>
          <output className={styles.bigCode} aria-label={t('remote.pair.code')}>
            {formatPairingCode(initialCode)}
          </output>
          <p className={styles.hint}>{t('remote.pair.ios.expiry')}</p>
          <Button variant="link" tone="muted" onClick={() => setPairHere(true)}>
            {t('remote.pair.ios.pairHere')}
          </Button>
        </div>
      </main>
    );
  }

  return (
    <main className={styles.screen} data-testid="pairing-screen">
      <form className={styles.column} onSubmit={submit}>
        <h1 className={styles.title}>{t('remote.pair.title')}</h1>
        <p className={styles.text}>{t('remote.pair.lead')}</p>
        {iosTab && <p className={styles.hint}>{t('remote.pair.ios.hint')}</p>}
        <label className={styles.label} htmlFor={codeId}>
          {t('remote.pair.code')}
        </label>
        <input
          id={codeId}
          className={`${styles.input} ${styles.codeInput}`}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          readOnly={pending}
          // Letters, digits, spaces and `-` are all taken (the server reads it the same way).
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          inputMode="text"
          enterKeyHint="go"
          maxLength={PAIRING_CODE_LENGTH + 4}
          aria-invalid={failure?.kind === 'invalid_code' ? true : undefined}
          // The Home Screen app is the one place to type it on iOS, so the keyboard opens there.
          autoFocus={initialCode === null}
        />
        <label className={styles.label} htmlFor={nameId}>
          {t('remote.pair.deviceName')}
        </label>
        <input
          id={nameId}
          className={styles.input}
          value={name}
          onChange={(e) => setName(e.target.value)}
          readOnly={pending}
          autoComplete="off"
          maxLength={64}
        />
        {failure !== null && (
          <p className={styles.error} role="alert">
            {failure.kind === 'other'
              ? t('remote.pair.error.other', { message: failure.message })
              : t(ERROR_KEYS[failure.kind])}
          </p>
        )}
        <Button type="submit" variant="primary" size="lg" className={styles.submit} disabled={!canSubmit} busy={pending}>
          {pending ? t('remote.pair.submitting') : t('remote.pair.submit')}
        </Button>
      </form>
    </main>
  );
}

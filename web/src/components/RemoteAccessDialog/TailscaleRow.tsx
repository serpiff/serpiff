// The Tailscale row of 「スマホからの接続」 (docs/design.md §91 「tailscale serve の実行」): what `tailscale serve` is doing for 443 now, and the
// button that runs it for the user (or takes it off again). Read when the dialog is opened and when the window is back; nothing is overwritten that is not ours.

import { ApiError } from '../../api/client';
import { useStartTailscaleServe, useStopTailscaleServe, useTailscaleStatus } from '../../api/remote';
import type { RemoteSettings, TailscaleStatus } from '../../api/remote';
import { useT } from '../../i18n';
import { Button } from '../Button/Button';
import { CommandRow } from '../DiffView/LspSetupNotice';
import formStyles from '../NewSessionForm/NewRepositoryDialog.module.css';
import { QrCode } from './QrCode';
import styles from './RemoteAccessDialog.module.css';

/** What takes only the `/` of 443 off (the same the Stop button runs; `reset` would take other serves too). */
const SERVE_OFF_COMMAND = 'tailscale serve --https=443 --set-path=/ off';

interface Props {
  /** `undefined` until the settings are read. */
  settings: RemoteSettings | undefined;
  /** Save this URL as the Tailscale URL. */
  onUseUrl: (url: string) => void;
  /** The URL is being saved. */
  savingUrl: boolean;
  /** A pairing QR is on show: the QR of the URL (and its note) is hidden, so there is one. */
  hideUrlQr: boolean;
  /** `Stop forwarding` succeeded (whatever state came back). */
  onStopped: () => void;
}

/** Two URLs as the server compares them: the host in lower case, a trailing `/` ignored. */
function sameUrl(a: string | null, b: string | null): boolean {
  const norm = (u: string | null) => (u === null ? null : u.trim().replace(/\/+$/, '').replace(/^(https?:\/\/)([^/]*)/i, (_, scheme: string, host: string) => scheme.toLowerCase() + host.toLowerCase()));
  return norm(a) === norm(b);
}

export function TailscaleRow({ settings, onUseUrl, savingUrl, hideUrlQr, onStopped }: Props) {
  const t = useT();
  const status = useTailscaleStatus();
  return (
    <div className={formStyles.field} data-testid="tailscale-row">
      <div className={formStyles.label}>{t('remote.ts.label')}</div>
      {status.data !== undefined ? (
        <Body status={status.data} settings={settings} onUseUrl={onUseUrl} savingUrl={savingUrl} hideUrlQr={hideUrlQr} onStopped={onStopped} />
      ) : status.isError ? (
        <div className={formStyles.error} role="alert">
          {t('remote.ts.loadFailed', { message: status.error.message })}
        </div>
      ) : (
        <div className={formStyles.hint} role="status">
          {t('remote.ts.loading')}
        </div>
      )}
    </div>
  );
}

function Body({ status, settings, onUseUrl, savingUrl, hideUrlQr, onStopped }: Props & { status: TailscaleStatus }) {
  const t = useT();
  const start = useStartTailscaleServe();
  const stop = useStopTailscaleServe();
  const running = start.isPending || stop.isPending;
  const port = settings?.port;
  // 409 `tailscale_not_ready`: the state changed under us; the re-read state is the answer, not an error.
  const stale = (e: Error | null) => e instanceof ApiError && e.code === 'tailscale_not_ready';
  const error = start.error !== null && !stale(start.error) ? t('remote.ts.runFailed', { message: start.error.message }) : stop.error !== null && !stale(stop.error) ? t('remote.ts.stopFailed', { message: stop.error.message }) : null;
  // A `serving` URL that is not the saved one (the server never overwrites a set URL; docs/design.md §91).
  const detected = status.state === 'serving' && status.url !== null && settings !== undefined && !sameUrl(status.url, settings.url) ? status.url : null;
  const conflict = status.state === 'conflict' ? conflictInfo(status.target ?? '', t) : null;

  return (
    <>
      {status.state === 'off' && (
        <div className={styles.tsLine}>
          <span className={`${styles.tsText} ${styles.tsStopped}`} aria-live="polite"><Mark>◼︎</Mark> {t('remote.ts.off')}</span>
          <Button
            size="sm"
            busy={start.isPending}
            disabled={running}
            onClick={() => {
              stop.reset();
              start.mutate();
            }}
          >
            {start.isPending ? t('remote.ts.running') : t('remote.ts.run')}
          </Button>
        </div>
      )}
      {status.state === 'serving' && (
        <div className={styles.tsLine}>
          <span className={`${styles.tsText} ${styles.tsOk}`} aria-live="polite"><Mark>✓</Mark> {port === undefined ? t('remote.ts.servingNoPort', { url: status.url ?? '' }) : t('remote.ts.serving', { url: status.url ?? '', port })}</span>
          <Button
            size="sm"
            busy={stop.isPending}
            disabled={running}
            onClick={() => {
              start.reset();
              stop.mutate(undefined, { onSuccess: onStopped });
            }}
          >
            {stop.isPending ? t('remote.ts.stopping') : t('remote.ts.stop')}
          </Button>
        </div>
      )}
      {status.state === 'serving' && status.url !== null && !hideUrlQr && (
        <div className={styles.pairing}>
          <QrCode value={status.url} label={t('remote.ts.qr')} />
          <div className={formStyles.hint}>{t('remote.ts.scan')}</div>
        </div>
      )}
      {conflict !== null && (
        <>
          <div className={styles.tsWarn} aria-live="polite"><Mark>⚠</Mark> {conflict.text}</div>
          {conflict.removable && (
            <>
              <div className={formStyles.hint}>{t('remote.ts.conflict.hint')}</div>
              <CommandRow command={SERVE_OFF_COMMAND} server="" copyLabel={t('common.copyCommand')} />
            </>
          )}
        </>
      )}
      {status.state === 'no_https' && <div className={styles.tsWarn} aria-live="polite"><Mark>⚠</Mark> {t('remote.ts.noHttps')}</div>}
      {status.state === 'not_running' && <div className={styles.tsWarn} aria-live="polite"><Mark>⚠</Mark> {status.message ? t('remote.ts.notRunning', { state: status.message }) : t('remote.ts.notRunningNoState')}</div>}
      {status.state === 'funnel' && <div className={styles.tsWarn} aria-live="polite"><Mark>⚠</Mark> {t('remote.ts.funnel')}</div>}
      {status.state === 'error' && (
        <div className={styles.tsError} role="alert">
          <Mark>⚠</Mark> {t('remote.ts.error', { message: status.message ?? '' })}
        </div>
      )}
      {status.state === 'not_found' && (
        <>
          <div className={styles.tsWarn} aria-live="polite"><Mark>⚠</Mark> {t('remote.ts.notFound')}</div>
          {settings !== undefined && <CommandRow command={`tailscale serve --bg ${settings.port}`} server="" copyLabel={t('common.copyCommand')} />}
        </>
      )}
      {detected !== null && (
        <div className={styles.tsLine}>
          <span className={styles.tsText} aria-live="polite">{t('remote.ts.detected', { url: detected })}</span>
          <Button size="sm" busy={savingUrl} disabled={savingUrl} onClick={() => onUseUrl(detected)}>
            {t('remote.ts.useUrl')}
          </Button>
        </div>
      )}
      {error !== null && (
        <div className={formStyles.error} role="alert">
          {error}
        </div>
      )}
      {status.cli !== null && <div className={formStyles.hint}>{t('remote.ts.cli', { path: status.cli })}</div>}
    </>
  );
}

/** The ◼︎/✓/⚠ before a state line: a second cue besides the colour, hidden from a screen reader (the sentence says it). */
function Mark({ children }: { children: string }) {
  return <span aria-hidden="true">{children}</span>;
}

/** The `conflict` sentence. `removable`: a background `/` handler, which `serve --https=443 --set-path=/ off` takes off; a TCP forward, plain HTTP
 * and a foreground serve (stopped in its own terminal) are not. */
function conflictInfo(target: string, t: ReturnType<typeof useT>): { text: string; removable: boolean } {
  if (target === 'foreground:443') return { text: t('remote.ts.conflict.foreground'), removable: false };
  if (target === 'http:443') return { text: t('remote.ts.conflict.http'), removable: false };
  if (target.startsWith('tcp:')) return { text: t('remote.ts.conflict.tcp', { target: target.slice('tcp:'.length) }), removable: false };
  const other = (what: string) => ({ text: t('remote.ts.conflict.other', { what }), removable: true });
  if (target.startsWith('path:')) return other(t('remote.ts.target.path', { path: target.slice('path:'.length) }));
  if (target.startsWith('redirect:')) return other(t('remote.ts.target.redirect', { url: target.slice('redirect:'.length) }));
  if (target === 'text') return other(t('remote.ts.target.text'));
  if (target === 'unknown') return other(t('remote.ts.target.unknown'));
  return { text: t('remote.ts.conflict', { target }), removable: true };
}

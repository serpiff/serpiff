// 「スマホからの接続」 (docs/design.md §91 「設定のダイアログ」): the Mac's side of remote access. Turn it on, the
// port and the Tailscale URL, the Tailscale row (serpiffd runs `tailscale serve`), a QR code and code to pair a phone, and the
// paired devices with Revoke. Opened from the settings popover (Review only) and from the home screen's "…" menu, through the
// store's `remoteAccessOpen` (`RemoteAccessHost` in `App` draws it); never drawn in remote mode, whose listener does not serve the
// management API.

import { useEffect, useRef, useState } from 'react';

import { postPairingCode, useRemoteDevices, useRemoteSettings, useRevokeRemoteDevice, useUpdateRemoteSettings } from '../../api/remote';
import type { PairingCode, RemoteDevice, RemoteSettings } from '../../api/remote';
import { useT } from '../../i18n';
import { confirmAction } from '../../lib/tauri';
import { devicePushLabel } from '../../lib/webPush';
import { formatPairingCode } from '../../lib/remoteAccess';
import { relativeTime } from '../../lib/relativeTime';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { Checkbox } from '../Field/Checkbox';
import { TextInput } from '../Field/TextInput';
import formStyles from '../NewSessionForm/NewRepositoryDialog.module.css';
import { QrCode } from './QrCode';
import { TailscaleRow } from './TailscaleRow';
import styles from './RemoteAccessDialog.module.css';

const PORT_ID = 'remote-access-port';
const URL_ID = 'remote-access-url';
const MIN_PORT = 1024;
const MAX_PORT = 65535;
/** How often the device list is read again while a pairing code is showing, so the new device appears by itself. */
const DEVICES_POLL_MS = 3000;

interface Props {
  onClose: () => void;
  /** A code already made (Storybook and tests); the dialog makes its own with `Add a device`. */
  initialPairing?: PairingCode;
}

function parsePort(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const n = Number(text.trim());
  return n >= MIN_PORT && n <= MAX_PORT ? n : null;
}

export function RemoteAccessDialog({ onClose, initialPairing }: Props) {
  const t = useT();
  const settings = useRemoteSettings();
  const update = useUpdateRemoteSettings();
  const enableRef = useRef<HTMLInputElement>(null);
  // The code on show, with the ids of the devices that were paired when it was made (`null` until the list is read): a device that
  // appears after that is the one the code was for.
  const [shown, setShown] = useState<{ code: PairingCode; known: number[] | null } | null>(initialPairing === undefined ? null : { code: initialPairing, known: null });
  const [added, setAdded] = useState<string | null>(null);
  const pairing = shown?.code ?? null;
  const now = useNow(pairing !== null);
  // No polling once the code has run out.
  const waiting = pairing !== null && Date.parse(pairing.expires_at) > now;
  const devices = useRemoteDevices(waiting ? DEVICES_POLL_MS : false);
  if (shown !== null && devices.data !== undefined) {
    if (shown.known === null) setShown({ ...shown, known: devices.data.map((d) => d.id) });
    else {
      const paired = devices.data.find((d) => !shown.known!.includes(d.id));
      if (paired !== undefined) {
        setShown(null);
        setAdded(paired.name);
      }
    }
  }
  function onPairing(p: PairingCode | null) {
    setAdded(null);
    setShown(p === null ? null : { code: p, known: devices.data?.map((d) => d.id) ?? null });
  }

  // The text of the two fields while they are edited; `null` follows the saved value.
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const data = settings.data;
  const portText = portDraft ?? (data === undefined ? '' : String(data.port));
  const urlText = urlDraft ?? data?.url ?? '';
  const portValue = parsePort(portText);
  const portInvalid = portDraft !== null && portValue === null;
  // The server saved a URL (after `tailscale serve`) or `This URL` did: the field follows it, not an older draft.
  const [seenUrl, setSeenUrl] = useState(data?.url);
  if (data !== undefined && data.url !== seenUrl) {
    setSeenUrl(data.url);
    setUrlDraft(null);
    // A code made while no URL was set has no QR; now that one is saved, drop it so `Add a device` makes one with the QR.
    if (shown?.code.pair_url === null && data.url !== null) setShown(null);
  }
  const dirty = data !== undefined && ((portDraft !== null && portDraft.trim() !== String(data.port)) || (urlDraft !== null && urlDraft.trim() !== (data.url ?? '')));

  function save(patch: Parameters<typeof update.mutate>[0], then?: () => void) {
    setSaveError(null);
    update.mutate(patch, {
      onSuccess: () => {
        // Turning it off drops the code (the server does too, docs/design.md §91).
        if (patch.enabled === false) onPairing(null);
        then?.();
      },
      onError: (e) => setSaveError(t('remote.saveFailed', { message: e.message })),
    });
  }

  function apply() {
    if (data === undefined || portInvalid || !dirty) return;
    const patch: { port?: number; url?: string } = {};
    if (portDraft !== null && portValue !== null && portValue !== data.port) patch.port = portValue;
    if (urlDraft !== null && urlDraft.trim() !== (data.url ?? '')) patch.url = urlDraft.trim();
    save(patch, () => {
      setPortDraft(null);
      setUrlDraft(null);
    });
  }

  return (
    <Dialog title={t('remote.title')} size="md" isolateKeys initialFocus={enableRef} onClose={onClose}>
      <div className={formStyles.form}>
        <div className={formStyles.field}>
          <Checkbox
            ref={enableRef}
            checked={data?.enabled ?? false}
            disabled={data === undefined || update.isPending}
            onChange={(e) => save({ enabled: e.target.checked })}
            label={t('remote.enable')}
          />
          <div className={formStyles.hint}>{t('remote.enable.hint')}</div>
          {data !== undefined && <StatusLine settings={data} />}
          {settings.isError && <div className={formStyles.error}>{t('remote.loadFailed')}</div>}
        </div>

        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor={PORT_ID}>
            {t('remote.port')}
          </label>
          <TextInput
            id={PORT_ID}
            className={styles.port}
            inputMode="numeric"
            value={portText}
            disabled={data === undefined}
            invalid={portInvalid}
            autoComplete="off"
            onChange={(e) => setPortDraft(e.target.value)}
            aria-describedby={`${PORT_ID}-hint`}
          />
          <div id={`${PORT_ID}-hint`} className={portInvalid ? formStyles.error : formStyles.hint} role={portInvalid ? 'alert' : undefined}>
            {portInvalid ? t('remote.port.invalid') : t('remote.port.hint', { port: data?.default_port ?? 3940 })}
          </div>
        </div>

        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor={URL_ID}>
            {t('remote.url')}
          </label>
          <TextInput
            id={URL_ID}
            type="url"
            mono
            value={urlText}
            disabled={data === undefined}
            placeholder={t('remote.url.placeholder')}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setUrlDraft(e.target.value)}
            aria-describedby={`${URL_ID}-hint`}
          />
          <div id={`${URL_ID}-hint`} className={formStyles.hint}>
            {t('remote.url.hint')}
          </div>
        </div>
        {saveError !== null && (
          <div className={formStyles.error} role="alert">
            {saveError}
          </div>
        )}
        <ButtonRow className={formStyles.actions}>
          <Button variant="primary" disabled={!dirty || portInvalid || update.isPending} onClick={apply}>
            {t('remote.apply')}
          </Button>
        </ButtonRow>

        <TailscaleRow settings={data} onUseUrl={(url) => save({ url })} savingUrl={update.isPending} />

        <AddDevice settings={data} pairing={pairing} added={added} now={now} onPairing={onPairing} />

        <div className={formStyles.field}>
          <div className={formStyles.label}>{t('remote.devices')}</div>
          <DeviceList devices={devices.data} failed={devices.isError} />
        </div>

        <ButtonRow className={formStyles.actions}>
          <Button onClick={onClose}>{t('common.close')}</Button>
        </ButtonRow>
      </div>
    </Dialog>
  );
}

function StatusLine({ settings }: { settings: RemoteSettings }) {
  const t = useT();
  if (!settings.enabled) return <div className={styles.status}>{t('remote.status.off')}</div>;
  if (settings.listener_error !== null) {
    return (
      <div className={`${styles.status} ${styles.statusBad}`} role="status">
        {t('remote.status.error', { error: settings.listener_error })}
      </div>
    );
  }
  return (
    <div className={styles.status} role="status" data-state={settings.listening ? 'listening' : 'stopped'}>
      {settings.listening ? t('remote.status.listening', { port: settings.port }) : t('remote.status.notListening')}
    </div>
  );
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function AddDevice({ settings, pairing, added, now, onPairing }: { settings: RemoteSettings | undefined; pairing: PairingCode | null; added: string | null; now: number; onPairing: (p: PairingCode | null) => void }) {
  const t = useT();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enabled = settings?.enabled === true;

  function add() {
    setPending(true);
    setError(null);
    postPairingCode().then(
      (p) => {
        onPairing(p);
        setPending(false);
      },
      (e: unknown) => {
        setError(t('remote.add.failed', { message: e instanceof Error ? e.message : '' }));
        setPending(false);
      },
    );
  }

  const left = pairing === null ? 0 : Date.parse(pairing.expires_at) - now;
  const expired = pairing !== null && left <= 0;
  const secs = Math.max(0, Math.ceil(left / 1000));
  return (
    <div className={formStyles.field}>
      <div>
        <Button onClick={add} busy={pending} disabled={!enabled}>
          {t('remote.add')}
        </Button>
      </div>
      {!enabled && <div className={formStyles.hint}>{t('remote.add.needsEnabled')}</div>}
      {error !== null && (
        <div className={formStyles.error} role="alert">
          {error}
        </div>
      )}
      {added !== null && (
        <div className={styles.added} role="status">
          {t('remote.add.added', { name: added })}
        </div>
      )}
      {pairing !== null && (
        <div className={styles.pairing} data-expired={expired ? 'true' : undefined}>
          {expired ? (
            <div className={formStyles.hint} role="status">
              {t('remote.add.expired')}
            </div>
          ) : (
            <>
              {pairing.pair_url !== null ? (
                <QrCode value={pairing.pair_url} label={t('remote.add.qr')} />
              ) : (
                <div className={formStyles.hint}>{t('remote.add.noUrl')}</div>
              )}
              <div className={styles.codeLabel}>{t('remote.add.code')}</div>
              <output className={styles.code}>{formatPairingCode(pairing.code)}</output>
              <div className={formStyles.hint}>{t('remote.add.expires', { time: t('time.minutesSeconds', { m: Math.floor(secs / 60), s: String(secs % 60).padStart(2, '0') }) })}</div>
              {pairing.pair_url !== null && <div className={formStyles.hint}>{t('remote.add.scan')}</div>}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function DeviceList({ devices, failed }: { devices: RemoteDevice[] | undefined; failed: boolean }) {
  const t = useT();
  const revoke = useRevokeRemoteDevice();
  const [error, setError] = useState<string | null>(null);
  if (devices === undefined) return failed ? <div className={formStyles.error}>{t('remote.loadFailed')}</div> : null;
  if (devices.length === 0) return <div className={formStyles.hint}>{t('remote.devices.empty')}</div>;
  async function onRevoke(d: RemoteDevice) {
    if (!(await confirmAction(t('remote.devices.revokeConfirm', { name: d.name })))) return;
    setError(null);
    revoke.mutate(d.id, { onError: (e) => setError(t('remote.devices.revokeFailed', { message: e.message })) });
  }
  return (
    <>
      <ul className={styles.devices}>
        {devices.map((d) => (
          <li key={d.id} className={styles.device}>
            <div className={styles.deviceText}>
              <div className={styles.deviceName}>{d.name}</div>
              <div className={formStyles.hint}>
                {t('remote.devices.paired', { when: relativeTime(d.created_at, t) })}
                {' / '}
                {d.last_used_at === null ? t('remote.devices.neverUsed') : t('remote.devices.lastUsed', { when: relativeTime(d.last_used_at, t) })}
              </div>
            </div>
            <DevicePushLabel push={d.push} />
            <Button size="sm" tone="danger" aria-label={t('remote.devices.revokeLabel', { name: d.name })} onClick={() => void onRevoke(d)} disabled={revoke.isPending}>
              {t('remote.devices.revoke')}
            </Button>
          </li>
        ))}
      </ul>
      {error !== null && (
        <div className={formStyles.error} role="alert">
          {error}
        </div>
      )}
    </>
  );
}

/** 「通知: オン」「通知: オフ」「通知: エラー 410」 (docs/design.md §97): the title holds the error's sentence and its time. */
function DevicePushLabel({ push }: { push: RemoteDevice['push'] }) {
  const t = useT();
  const label = devicePushLabel(push, t);
  return (
    <span className={push.error !== null ? `${styles.devicePush} ${styles.devicePushError}` : styles.devicePush} title={label.title}>
      {label.text}
    </span>
  );
}

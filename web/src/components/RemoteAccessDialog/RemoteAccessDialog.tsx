// 「スマホからの接続」 (docs/design.md §91 「設定のダイアログ」): the Mac's side of remote access. Turn it on, the
// port and the Tailscale URL, the Tailscale row (serpiffd runs `tailscale serve`), a QR code and code to pair a phone, and the
// paired devices with Revoke. Opened from the settings popover (Review only) and from the home screen's "…" menu, through the
// store's `remoteAccessOpen` (`RemoteAccessHost` in `App` draws it); never drawn in remote mode, whose listener does not serve the
// management API.

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';

import { deletePairingCode, postPairingCode, remoteKeys, usePairingCodeState, useRemoteDevices, useRemoteSettings, useRevokeRemoteDevice, useTailscaleStatus, useUpdateRemoteSettings } from '../../api/remote';
import type { PairingCode, RemoteDevice, RemoteSettings } from '../../api/remote';
import { useT } from '../../i18n';
import { confirmAction } from '../../lib/tauri';
import { devicePushLabel } from '../../lib/webPush';
import { addDeviceGate, formatPairingCode, pairingVerdict } from '../../lib/remoteAccess';
import type { AddDeviceGate } from '../../lib/remoteAccess';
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
  const qc = useQueryClient();
  // The code on show.
  const [pairing, setShown] = useState<PairingCode | null>(initialPairing ?? null);
  const [added, setAdded] = useState<string | null>(null);
  // The code on show was closed because the server no longer takes it (docs/design.md §91 「ペアリングのコードの状態」).
  const [unusable, setUnusable] = useState(false);
  // Counts the stops of the forwarding: a code asked for before one that arrives after it is dropped.
  const stopCount = useRef(0);
  // Requests of `Add a device` and `Cancel` on their way: a `none` read meanwhile is the server's answer to the very code we are making or
  // cancelling, so it is not taken for a code that stopped working.
  const requests = useRef(0);
  const now = useNow(pairing !== null);
  // The server is not asked once the code has run out.
  const waiting = pairing !== null && Date.parse(pairing.expires_at) > now;
  const devices = useRemoteDevices();
  // One query per code (`remoteKeys.pairingCode`): an answer read before this code was made is never taken for this one's.
  const pairingState = usePairingCodeState(pairing?.code ?? null, waiting);
  const answer = pairingState.data;
  useEffect(() => {
    if (pairing === null || !waiting || answer === undefined) return;
    // The server reads a code past its expiry as `none`, while `waiting` follows a clock that ticks once a second: leave that to the expiry note.
    if (Date.parse(pairing.expires_at) <= Date.now()) return;
    const verdict = pairingVerdict(pairing.code, answer);
    if (verdict.kind === 'wait') return;
    // Dropped, not kept: the next read (every 3 s) judges again.
    if (verdict.kind === 'unusable' && requests.current > 0) return;
    closeIfShown(pairing);
    if (verdict.kind === 'added') setAdded(verdict.name);
    else setUnusable(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `closeIfShown` only uses the state setter
  }, [answer, pairingState.dataUpdatedAt, pairing, waiting, qc]);
  // Whenever the code on show goes away or is replaced by another (added, unusable, a stop, Cancel, Close, the forwarding gone, a URL saved,
  // turned off, `Add a device` pressed again), the device list is read again: it is not polled, and the phone may have paired with
  // the earlier code just before, unseen by the read of the state.
  const prevPairing = useRef(pairing);
  useEffect(() => {
    if (prevPairing.current !== null && pairing !== prevPairing.current) void qc.invalidateQueries({ queryKey: remoteKeys.devices() });
    prevPairing.current = pairing;
  }, [pairing, qc]);
  function closeIfShown(p: PairingCode) {
    setShown((s) => (s === p ? null : s));
  }
  function onPairing(p: PairingCode | null) {
    setAdded(null);
    setUnusable(false);
    setShown(p);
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
    if (pairing?.pair_url === null && data.url !== null) setShown(null);
  }
  // `Add a device` needs the forwarding to be up (docs/design.md §91): when the state read says it is not, the code on show is closed.
  // Not during the first read of the state, nor before the settings are read (a read again follows the last state). The server's code is left to run out, as when the dialog is closed.
  const tailscale = useTailscaleStatus();
  const gate = addDeviceGate(tailscale, data?.url);
  if (data !== undefined && gate.kind === 'blocked') {
    if (pairing !== null) setShown(null);
    // The "unusable" note says to press `Add a device`, which cannot be pressed now: the gate's own note says what to do.
    if (unusable) setUnusable(false);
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

        <TailscaleRow
          settings={data}
          onUseUrl={(url) => save({ url })}
          savingUrl={update.isPending}
          // One QR at a time: the pairing one hides the one of the Tailscale URL while it can be scanned.
          hideUrlQr={waiting && pairing.pair_url !== null}
          onStopped={() => {
            stopCount.current += 1;
            onPairing(null);
          }}
        />

        <AddDevice settings={data} gate={gate} pairing={pairing} added={added} unusable={unusable} now={now} stopCount={stopCount} onRequest={(delta) => (requests.current += delta)} onClearUnusable={() => setUnusable(false)} onPairing={onPairing} closeIfShown={closeIfShown} />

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

interface AddDeviceProps {
  settings: RemoteSettings | undefined;
  gate: AddDeviceGate;
  pairing: PairingCode | null;
  added: string | null;
  unusable: boolean;
  now: number;
  stopCount: MutableRefObject<number>;
  /** Counts the requests of `Add a device` and `Cancel` on their way (+1 at the start, -1 at the end). */
  onRequest: (delta: 1 | -1) => void;
  onClearUnusable: () => void;
  onPairing: (p: PairingCode | null) => void;
  /** Closes the box if this very code is still on show. */
  closeIfShown: (p: PairingCode) => void;
}

function AddDevice({ settings, gate, pairing, added, unusable, now, stopCount, onRequest, onClearUnusable, onPairing, closeIfShown }: AddDeviceProps) {
  const t = useT();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // `Cancel` and `Add a device` exclude each other while one is on its way: a code made now could be cancelled by that
  // request, and a code made by the one in flight could be the one cancelled.
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const enabled = settings?.enabled === true;
  // The button that closed the box gives the focus back to `Add a device` (the button that had it is gone).
  const addRef = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  // The mark is cleared on any change of the box, so one left by a Cancel whose box had already closed does not move the focus later.
  useEffect(() => {
    if (pairing === null && refocus.current) addRef.current?.focus();
    refocus.current = false;
  }, [pairing]);

  function cancel(p: PairingCode) {
    setCancelling(true);
    setCancelError(null);
    onRequest(1);
    deletePairingCode().then(
      () => {
        onRequest(-1);
        refocus.current = true;
        // Only if this code is still the one on show (a stop or a device added closed it meanwhile).
        closeIfShown(p);
        setCancelling(false);
      },
      (e: unknown) => {
        onRequest(-1);
        setCancelError(t('remote.add.cancelFailed', { message: e instanceof Error ? e.message : '' }));
        setCancelling(false);
      },
    );
  }

  function add() {
    setPending(true);
    setError(null);
    setCancelError(null);
    onClearUnusable();
    onRequest(1);
    const stops = stopCount.current;
    postPairingCode().then(
      (p) => {
        onRequest(-1);
        // The forwarding was stopped while this was on its way: the phone could not reach it anyway.
        if (stops === stopCount.current) onPairing(p);
        setPending(false);
      },
      (e: unknown) => {
        onRequest(-1);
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
        <Button ref={addRef} onClick={add} busy={pending} disabled={!enabled || gate.kind !== 'allowed' || cancelling}>
          {t('remote.add')}
        </Button>
      </div>
      {!enabled && <div className={formStyles.hint}>{t('remote.add.needsEnabled')}</div>}
      {enabled && gate.needsServe && <div className={formStyles.hint}>{t('remote.add.needsServe')}</div>}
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
      {unusable && (
        <div className={formStyles.hint} role="status">
          {t('remote.add.unusable')}
        </div>
      )}
      {pairing !== null && (
        <div className={styles.pairing} data-expired={expired ? 'true' : undefined}>
          {expired ? (
            <>
              <div className={formStyles.hint} role="status">
                {t('remote.add.expired')}
              </div>
              <div>
                <Button
                  size="sm"
                  onClick={() => {
                    refocus.current = true;
                    onPairing(null);
                  }}
                >
                  {t('common.close')}
                </Button>
              </div>
            </>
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
              {cancelError !== null && (
                <div className={formStyles.error} role="alert">
                  {cancelError}
                </div>
              )}
              <div>
                <Button size="sm" busy={cancelling} disabled={pending} onClick={() => cancel(pairing)}>
                  {t('common.cancel')}
                </Button>
              </div>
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

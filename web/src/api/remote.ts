// Remote access from a phone (docs/design.md §91): the management API of the Mac's own window
// (`GET`/`PUT /api/remote/settings`, `GET`/`POST`/`DELETE /api/remote/pairing-code`, `GET /api/remote/devices`,
// `DELETE /api/remote/devices/{id}`), the `tailscale serve` control (`GET` / `POST` / `DELETE /api/remote/tailscale[/serve]`, §91
// 「tailscale serve の実行」) and the phone's `POST /api/remote/pair`.

import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiDelete, apiGet, apiPost, apiPut } from './client';

export interface RemoteSettings {
  enabled: boolean;
  port: number;
  default_port: number;
  /** The `tailscale serve` URL, or `null` before it is set. */
  url: string | null;
  /** The outward listener is up. */
  listening: boolean;
  /** Why it could not be started (the port taken), `null` otherwise. */
  listener_error: string | null;
}

/** `PUT /api/remote/settings`: a partial update; an empty `url` clears it. */
export interface RemoteSettingsPatch {
  enabled?: boolean;
  port?: number;
  url?: string;
}

export interface PairingCode {
  code: string;
  /** ISO 8601 (UTC). */
  expires_at: string;
  /** `<url>/pair#code=<code>`, `null` while the Tailscale URL is not set. */
  pair_url: string | null;
}

/** A device's Web Push state in the Mac's device list (docs/design.md §97). `error` starts with the status (`410 expired`),
 * or is `error <text>` when nothing answered; `error_at` is ISO 8601 (UTC). */
export interface DevicePush {
  subscribed: boolean;
  error: string | null;
  error_at: string | null;
}

export interface RemoteDevice {
  id: number;
  name: string;
  created_at: string;
  last_used_at: string | null;
  push: DevicePush;
}

// -- Web Push, the phone's side (docs/design.md §97) -----------------------------------------------

export type PushKind = 'review_requested' | 'ci_failed' | 'ci_passed' | 'comment';
export type PushKinds = Record<PushKind, boolean>;

/** What a device that never subscribed shows (and the server's first-subscription default): `ci_passed` off. */
export const DEFAULT_PUSH_KINDS: PushKinds = { review_requested: true, ci_failed: true, ci_passed: false, comment: true };

/** The four triggers in the order the sheet lists them. */
export const PUSH_KINDS: readonly PushKind[] = ['review_requested', 'ci_failed', 'ci_passed', 'comment'];

export interface PushState {
  /** base64url of the uncompressed P-256 point: `applicationServerKey` once decoded. */
  vapid_public_key: string;
  subscribed: boolean;
  kinds: PushKinds;
  /** The device row's last send error (`410 expired`), `null` when none. */
  error: string | null;
}

/** What `PushSubscription.toJSON()` gives (`expirationTime` is dropped by the server). */
export interface PushSubscriptionBody {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
}

export interface PushTestResult {
  ok: boolean;
  status: number;
}

export function getPushState(): Promise<PushState> {
  return apiGet<PushState>('/api/remote/push');
}

/** `subscription: null` leaves the subscription alone and changes only `kinds` (409 `not_subscribed` without one). */
/** Answers what `GET` does (the state after the change). */
export function putPush(subscription: PushSubscriptionBody | null, kinds?: PushKinds): Promise<PushState> {
  return apiPut<PushState>('/api/remote/push', kinds === undefined ? { subscription } : { subscription, kinds });
}

export function deletePush(): Promise<void> {
  return apiDelete<void>('/api/remote/push');
}

export function postPushTest(): Promise<PushTestResult> {
  return apiPost<PushTestResult>('/api/remote/push/test');
}

export type TailscaleState = 'not_found' | 'not_running' | 'no_https' | 'funnel' | 'serving' | 'conflict' | 'off' | 'error';

/** `GET /api/remote/tailscale` (and what `POST` / `DELETE` .../serve answer). A value that does not apply is `null`. */
export interface TailscaleStatus {
  state: TailscaleState;
  /** The `tailscale` found (a path), `null` for `not_found`. */
  cli: string | null;
  /** `<Mac>.<tailnet>.ts.net`. */
  host: string | null;
  /** `https://<host>`. */
  url: string | null;
  /** Where 443 goes now (`conflict`): a Proxy value, `path:…`, `redirect:…`, `text`, `tcp:…`, `http:443` or `foreground:443`. */
  target: string | null;
  /** `not_running`: the `BackendState`; `error`: the CLI's own words. */
  message: string | null;
}

export const remoteKeys = {
  settings: () => ['remote', 'settings'] as const,
  tailscale: () => ['remote', 'tailscale'] as const,
  devices: () => ['remote', 'devices'] as const,
  /** One query per code on show: an answer read for the code before it is never taken for the one after. */
  pairingCode: (code: string) => ['remote', 'pairing-code', code] as const,
};

export function remoteSettingsQueryOptions() {
  return queryOptions({
    queryKey: remoteKeys.settings(),
    queryFn: () => apiGet<RemoteSettings>('/api/remote/settings'),
    // `listening` changes by itself (a task that ended): read again when the dialog is opened again.
    staleTime: 0,
  });
}

export function useRemoteSettings() {
  return useQuery(remoteSettingsQueryOptions());
}

export function useUpdateRemoteSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: RemoteSettingsPatch) => apiPut<RemoteSettings>('/api/remote/settings', patch),
    onSuccess: async (settings, patch) => {
      qc.setQueryData(remoteKeys.settings(), settings);
      // The port decides what counts as ours: a `serving` read before the change may be stale now. Other saves do not touch it, so the CLI is not asked again.
      if (patch.port !== undefined) await qc.invalidateQueries({ queryKey: remoteKeys.tailscale() });
    },
  });
}

export function useRemoteDevices() {
  return useQuery({
    queryKey: remoteKeys.devices(),
    queryFn: async () => (await apiGet<{ devices: RemoteDevice[] }>('/api/remote/devices')).devices,
    staleTime: 0,
  });
}

/** How often the state of the code on show is asked (docs/design.md §91 「ペアリングのコードの状態」). */
export const PAIRING_STATE_POLL_MS = 3000;

/** `GET /api/remote/pairing-code`: what became of the last code the server made. `device` is set once the device is saved. */
export interface PairingCodeState {
  code: string | null;
  state: 'active' | 'used' | 'none';
  device: { id: number; name: string } | null;
}

/** Asks for the state of the code on show, every 3 s and when the window is back. `enabled` is false when no code is on show or it has run out. */
export function usePairingCodeState(code: string | null, enabled: boolean) {
  return useQuery({
    queryKey: remoteKeys.pairingCode(code ?? ''),
    queryFn: () => apiGet<PairingCodeState>('/api/remote/pairing-code'),
    enabled: enabled && code !== null,
    staleTime: 0,
    refetchInterval: PAIRING_STATE_POLL_MS,
    refetchOnWindowFocus: true,
  });
}

export function useRevokeRemoteDevice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => apiDelete<void>(`/api/remote/devices/${id}`),
    onSettled: () => qc.invalidateQueries({ queryKey: remoteKeys.devices() }),
  });
}

/** `POST /api/remote/pairing-code`: a fresh one-time code (the previous one stops working). */
export function postPairingCode(): Promise<PairingCode> {
  return apiPost<PairingCode>('/api/remote/pairing-code');
}

/** `DELETE /api/remote/pairing-code`: the issued code stops working (204, also when there is none). */
export function deletePairingCode(): Promise<void> {
  return apiDelete<void>('/api/remote/pairing-code');
}

/** `POST /api/remote/pair` (the phone): the code and a name for the device, answered with the device token. */
export function postPair(code: string, deviceName: string): Promise<{ token: string }> {
  return apiPost<{ token: string }>('/api/remote/pair', { code, device_name: deviceName });
}

export function useTailscaleStatus() {
  return useQuery({
    queryKey: remoteKeys.tailscale(),
    queryFn: () => apiGet<TailscaleStatus>('/api/remote/tailscale'),
    // Tailscale changes outside serpiff (the app quit, a serve set in a terminal): read again whenever the dialog is opened,
    // and when the window is back (the app's default is off, `api/queryDefaults.ts`). Not on a timer.
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
}

/** `POST /api/remote/tailscale/serve`: run `tailscale serve --bg <port>`. The server saves the URL when it was empty, so settings are read again. */
export function useStartTailscaleServe() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiPost<TailscaleStatus>('/api/remote/tailscale/serve'),
    // Settings first, so the saved URL is in before the new state is: no flash of a "detected URL".
    onSuccess: async (status) => {
      await qc.invalidateQueries({ queryKey: remoteKeys.settings() });
      // Drop a read that is on its way (it started before this result): it would put an older state over it.
      await qc.cancelQueries({ queryKey: remoteKeys.tailscale() });
      qc.setQueryData(remoteKeys.tailscale(), status);
    },
    onError: () => qc.invalidateQueries({ queryKey: remoteKeys.tailscale() }),
  });
}

/** `DELETE /api/remote/tailscale/serve`: take only the `/` of 443 off. */
export function useStopTailscaleServe() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiDelete<TailscaleStatus>('/api/remote/tailscale/serve'),
    onSuccess: async (status) => {
      await qc.cancelQueries({ queryKey: remoteKeys.tailscale() });
      qc.setQueryData(remoteKeys.tailscale(), status);
    },
    onError: () => qc.invalidateQueries({ queryKey: remoteKeys.tailscale() }),
  });
}

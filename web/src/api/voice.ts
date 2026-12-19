// The voice input routes (docs/design.md §82 「API」): the model's state, its download, and the transcription.

import { useCallback, useEffect, useState } from 'react';

import { ApiError, apiDelete, apiGet, apiPost, parseErrorBody, VOICE_HEADER } from './client';
import { getToken } from './token';

/** `GET /api/voice/model`: where the speech model is. `model` is the name to show, given by the server (§82 「API」). */
export type VoiceModelStatus =
  | { state: 'absent'; total: number; model: string }
  | { state: 'downloading'; received: number; total: number; model: string }
  | { state: 'ready'; model: string }
  | { state: 'failed'; error: string; model: string };

/** What a status is read as when the server sends something else (an older server, a mock): not a status at all. */
export function parseVoiceModelStatus(data: unknown): VoiceModelStatus | null {
  if (data === null || typeof data !== 'object' || !('state' in data)) return null;
  const d = data as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const model = typeof d.model === 'string' ? d.model : '';
  switch (d.state) {
    case 'absent':
      return { state: 'absent', total: num(d.total), model };
    case 'downloading':
      return { state: 'downloading', received: num(d.received), total: num(d.total), model };
    case 'ready':
      return { state: 'ready', model };
    case 'failed':
      return { state: 'failed', error: typeof d.error === 'string' ? d.error : '', model };
    default:
      return null;
  }
}

/** The share of the download that is done, 0 … 100 (whole numbers). */
export function downloadPercent(status: { received: number; total: number }): number {
  if (!(status.total > 0)) return 0;
  return Math.max(0, Math.min(100, Math.floor((status.received / status.total) * 100)));
}

async function asStatus(p: Promise<unknown>): Promise<VoiceModelStatus> {
  const status = parseVoiceModelStatus(await p);
  if (status === null) throw new ApiError(0, 'unexpected answer from /api/voice/model');
  return status;
}

export const getVoiceModel = (): Promise<VoiceModelStatus> => asStatus(apiGet('/api/voice/model'));
/** Starts the download (a running one is not started again) and answers with the status. */
export const startVoiceModel = (): Promise<VoiceModelStatus> => announce(asStatus(apiPost('/api/voice/model', undefined, VOICE_HEADER)));
/** Stops a download or deletes the model. */
export const deleteVoiceModel = (): Promise<VoiceModelStatus> => announce(asStatus(apiDelete('/api/voice/model', undefined, VOICE_HEADER)));

/**
 * The answer of a POST / DELETE is the newest state there is, as long as no event came while it was on its way (§82 「実装で決めたこと」):
 * then the watchers hear it (and `latest` follows), so a watcher that joins after it is not told an older state, which the events
 * may not have caught up with yet. When an event did come meanwhile, the answer is not announced (a download that failed at once
 * publishes `failed` before the POST's `downloading` is answered), and it is not known whether the answer or the event the connection
 * remembers is newer: `latest` is dropped, so no watcher that joins later is told it, and the state is read again by the same rule
 * (announced only if no event came while that read was on its way; if one did, that event is newer than the read, and it is what
 * `latest` holds now). A read that fails announces nothing: when the server cannot be reached the events are cut too, and what comes
 * after (the first event of the connection made again, or the read after it is given up) catches up. The caller gets the answer at once, not after the read. `p` must be the request just sent: `heard` is read now, when it leaves.
 */
function announce(p: Promise<VoiceModelStatus>): Promise<VoiceModelStatus> {
  const sentAt = heard;
  return p.then((status) => {
    if (heard === sentAt) {
      if (watchers.size > 0) emit(status);
    } else if (watchers.size > 0) {
      latest = null;
      const readAt = heard;
      void getVoiceModel().then(
        (current) => {
          if (heard === readAt && watchers.size > 0) hear(current);
        },
        () => undefined,
      );
    }
    return status;
  });
}

/**
 * `POST /api/voice/transcribe`: the PCM (16 kHz mono s16le) becomes text. The `signal` aborts the request, which
 * makes the server stop the inference: the abort comes out as it is (an `AbortError`), not as an `ApiError`.
 * The 409 codes are on the `ApiError`: `voice_model_missing`, `voice_model_invalid`, `voice_cancelled`.
 */
export async function transcribe(pcm: Uint8Array, signal?: AbortSignal): Promise<string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream', ...VOICE_HEADER };
  const token = getToken();
  if (token !== null) headers['X-Serpiff-Token'] = token;
  let res: Response;
  try {
    res = await fetch('/api/voice/transcribe', { method: 'POST', headers, body: pcm as BodyInit, signal });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new ApiError(0, e instanceof Error ? e.message : 'network error');
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (!res.ok) {
    const parsed = parseErrorBody(data);
    throw new ApiError(res.status, parsed.message ?? (res.statusText || `request failed with status ${res.status}`), undefined, undefined, undefined, undefined, parsed.code);
  }
  const out = data !== null && typeof data === 'object' && 'text' in data ? (data as { text: unknown }).text : undefined;
  if (typeof out !== 'string') throw new ApiError(res.status, 'unexpected answer from /api/voice/transcribe');
  return out;
}

// One `EventSource` for the whole page, shared by every watcher and counted (the chat box and the settings both watch; each
// connection holds one of the browser's few per origin). It closes with the last watcher.
const watchers = new Set<(status: VoiceModelStatus) => void>();
let shared: EventSource | null = null;
/** The latest status the open connection gave, for a watcher that joins later (the server tells only on connecting). */
let latest: VoiceModelStatus | null = null;
/**
 * How many times the server's state came in (an event, or the read after the connection was given up). Only ever goes up: `announce` compares
 * it with what it was when a request was sent, so it needs no reset (a reset could make a changed number look unchanged).
 */
let heard = 0;
let reopen: ReturnType<typeof setTimeout> | null = null;
const REOPEN_AFTER_MS = 3000;

function emit(status: VoiceModelStatus): void {
  latest = status;
  for (const w of [...watchers]) w(status);
}

/** A state from the server itself (not the answer to our own POST / DELETE, which `announce` hands out). */
function hear(status: VoiceModelStatus): void {
  heard++;
  emit(status);
}

function openShared(): void {
  // A new connection tells the state itself on connecting; what was remembered from the one before is not replayed.
  latest = null;
  const token = getToken();
  const source = new EventSource(`/api/voice/model/events${token !== null ? `?token=${encodeURIComponent(token)}` : ''}`);
  shared = source;
  source.addEventListener('status', (e) => {
    try {
      const status = parseVoiceModelStatus(JSON.parse((e as MessageEvent<string>).data));
      if (status !== null) hear(status);
    } catch {
      // A line that is not JSON: the next one is read.
    }
  });
  source.addEventListener('error', () => {
    // The browser retries a dropped connection itself; a CLOSED one it gave up on (the server refused, it was restarted
    // behind a proxy ...). What happened meanwhile is read once, and the connection is made again a little later.
    if (source.readyState !== EventSource.CLOSED) return;
    source.close();
    if (shared === source) shared = null;
    latest = null;
    void getVoiceModel().then(hear, () => undefined);
    if (reopen === null && watchers.size > 0) {
      reopen = setTimeout(() => {
        reopen = null;
        if (watchers.size > 0 && shared === null) openShared();
      }, REOPEN_AFTER_MS);
    }
  });
}

/** Closes the shared connection and forgets everything (tests: the module's state outlives a test). */
export function resetVoiceWatch(): void {
  shared?.close();
  shared = null;
  latest = null;
  watchers.clear();
  if (reopen !== null) clearTimeout(reopen);
  reopen = null;
}

/**
 * `GET /api/voice/model/events`: the status now and at each change. `EventSource` cannot set a header, so the token
 * rides in the query (as in `useSessionEvents`). The connection is shared (see above). Returns the function that stops watching.
 */
export function watchVoiceModel(onStatus: (status: VoiceModelStatus) => void): () => void {
  if (typeof EventSource === 'undefined') return () => undefined;
  watchers.add(onStatus);
  if (shared === null) openShared();
  else if (latest !== null) {
    const known = latest;
    queueMicrotask(() => {
      if (watchers.has(onStatus)) onStatus(known);
    });
  }
  return () => {
    watchers.delete(onStatus);
    if (watchers.size === 0) {
      shared?.close();
      shared = null;
      latest = null;
      if (reopen !== null) clearTimeout(reopen);
      reopen = null;
    }
  };
}

/**
 * The model's status for a screen that shows it (the settings): read once, then followed through the events for as long
 * as the screen is mounted. `status` is `null` until the first answer; `unreadable` when the server could not be asked.
 */
export function useVoiceModelStatus(): { status: VoiceModelStatus | null; setStatus: (status: VoiceModelStatus) => void; unreadable: boolean } {
  const [status, setStatusState] = useState<VoiceModelStatus | null>(null);
  const [unreadable, setUnreadable] = useState(false);
  const setStatus = useCallback((s: VoiceModelStatus) => {
    setStatusState(s);
    setUnreadable(false);
  }, []);
  useEffect(() => {
    let live = true;
    // What the events say is newer than the first read; the read only fills the gap before they connect.
    let heard = false;
    void getVoiceModel().then(
      (s) => {
        if (live && !heard) setStatus(s);
      },
      () => {
        if (live && !heard) setUnreadable(true);
      },
    );
    const stop = watchVoiceModel((s) => {
      heard = true;
      if (live) setStatus(s);
    });
    return () => {
      live = false;
      stop();
    };
  }, [setStatus]);
  return { status, setStatus, unreadable };
}

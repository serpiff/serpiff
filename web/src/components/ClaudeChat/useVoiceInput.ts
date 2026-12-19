// The state of the chat box's voice input (docs/design.md §82 「入力欄での操作」, 「モデル」): the model is checked
// (and fetched once the reader agrees), the microphone is recorded, and the text comes back from the server.
//
//   idle → starting (the model is asked after, the microphone is asked for) → recording → transcribing → idle
//          starting → consent (no model) → downloading → idle (the reader presses the button again)
//
// `ChatComposer` draws it and puts the text in the box. The audio is only in memory here: nothing is saved.

import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError } from '../../api/client';
import { deleteVoiceModel, getVoiceModel, startVoiceModel, transcribe, watchVoiceModel } from '../../api/voice';
import type { VoiceModelStatus } from '../../api/voice';
import { canRecord, startRecording } from '../../lib/voiceRecorder';
import type { Recording } from '../../lib/voiceRecorder';
import { VOICE_MAX_SECONDS } from '../../lib/voicePcm';
import { claimVoice, markRecording, releaseVoice, useVoiceHeldElsewhere } from '../../lib/voiceActive';
import { isModalDialogOpen } from '../../lib/searchBar';

export type VoicePhase = 'idle' | 'starting' | 'consent' | 'downloading' | 'recording' | 'transcribing';

/** What the line above the box says (docs/design.md §82). `message` is the server's or the browser's own words, when there are any. */
export type VoiceNotice =
  | { kind: 'denied' }
  | { kind: 'noDevice' }
  | { kind: 'unavailable' }
  | { kind: 'empty' }
  | { kind: 'cancelled' }
  | { kind: 'interrupted' }
  | { kind: 'downloadStopped' }
  | { kind: 'invalid' }
  | { kind: 'modelReady' }
  | { kind: 'failed'; message: string };

export interface VoiceInput {
  phase: VoicePhase;
  /** The loudness of the latest moment, 0 … 1. */
  level: number;
  /** Seconds since the recording began. */
  elapsed: number;
  notice: VoiceNotice | null;
  dismissNotice: () => void;
  /** The model's state: what the consent dialog tells (`absent` / `failed`) and the progress (`downloading`). */
  model: VoiceModelStatus | null;
  /** The button and the shortcut: starts, or stops (and turns it into text). */
  toggle: () => void;
  /** Another box holds the microphone (it records or waits for its text): this one cannot start (§82: one at a time). */
  heldElsewhere: boolean;
  /** Esc: throws the recording away (or gives up the start, while the microphone is awaited). */
  discard: (becauseHidden?: boolean) => void;
  /** Stops waiting for the text. */
  cancelTranscribing: () => void;
  /** The dialog's answers. */
  accept: () => void;
  decline: () => void;
  /** Stops the download. */
  cancelDownload: () => void;
}

/** How often the meter is refreshed (ms): the microphone gives a chunk about every 40 ms, and drawing each is more than the eye follows. */
const LEVEL_INTERVAL_MS = 80;
/** Less than 0.1 s (1,600 samples, 3,200 bytes) is not sent: the server would answer an empty text without running the model (only an empty body or an odd length is a 400), so the request is saved. */
const MIN_PCM_BYTES = 3200;

function micNotice(e: unknown): VoiceNotice {
  const name = e instanceof Error || (typeof DOMException !== 'undefined' && e instanceof DOMException) ? e.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return { kind: 'denied' };
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return { kind: 'noDevice' };
  return { kind: 'failed', message: e instanceof Error ? e.message : '' };
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : '');

/** What the states start as (for Storybook: a recording or a download cannot be had there). */
export interface VoiceInitial {
  phase?: VoicePhase;
  level?: number;
  elapsed?: number;
  notice?: VoiceNotice | null;
  model?: VoiceModelStatus | null;
}

export function useVoiceInput({ onText, initial }: { onText: (text: string) => void; initial?: VoiceInitial }): VoiceInput {
  const [phase, setPhaseState] = useState<VoicePhase>(initial?.phase ?? 'idle');
  const phaseRef = useRef<VoicePhase>(initial?.phase ?? 'idle');
  const [level, setLevel] = useState(initial?.level ?? 0);
  const [elapsed, setElapsed] = useState(initial?.elapsed ?? 0);
  const [notice, setNotice] = useState<VoiceNotice | null>(initial?.notice ?? null);
  const [model, setModel] = useState<VoiceModelStatus | null>(initial?.model ?? null);
  const recording = useRef<Recording | null>(null);
  const abort = useRef<AbortController | null>(null);
  const stopWatching = useRef<(() => void) | null>(null);
  const tick = useRef<ReturnType<typeof setInterval> | null>(null);
  const limit = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(false);
  // Which start is current: a start that was given up (Esc, the button) while the microphone was awaited lets the recording go when it comes.
  const startGen = useRef(0);
  // The POST that began the download, so a cancel right after the yes is sent after it (not before: the DELETE would be answered first).
  const startPending = useRef<Promise<unknown> | null>(null);
  const [holderId] = useState(() => Symbol('voice'));
  const heldElsewhere = useVoiceHeldElsewhere(holderId);
  const onTextRef = useRef(onText);
  useEffect(() => {
    onTextRef.current = onText;
  });

  const setPhase = useCallback((p: VoicePhase) => {
    phaseRef.current = p;
    setPhaseState(p);
  }, []);
  const clearClock = useCallback(() => {
    if (tick.current !== null) clearInterval(tick.current);
    if (limit.current !== null) clearTimeout(limit.current);
    tick.current = null;
    limit.current = null;
  }, []);
  const unwatch = useCallback(() => {
    stopWatching.current?.();
    stopWatching.current = null;
  }, []);

  // One box records at a time; the page learns that this one does (so the sidebar card's Esc leaves the key to it).
  useEffect(() => {
    if (phase === 'starting' || phase === 'recording' || phase === 'transcribing') claimVoice(holderId);
    else releaseVoice(holderId);
    markRecording(holderId, phase === 'starting' || phase === 'recording');
  }, [phase, holderId]);
  useEffect(() => {
    alive.current = true;
    return () => {
      releaseVoice(holderId);
      // Gone with the box: the microphone is let go, the request is cut, the events are not listened to.
      alive.current = false;
      clearClock();
      recording.current?.cancel();
      recording.current = null;
      abort.current?.abort();
      stopWatching.current?.();
      stopWatching.current = null;
    };
  }, [clearClock, holderId]);

  /** The download ended (or was never there): `ready` and `failed` say so above the box; the reader presses the button again to record
   * (a recording does not start by itself: the microphone must not open unasked). */
  const settle = useCallback(
    (status: VoiceModelStatus, stopped = false) => {
      setModel(status);
      setPhase('idle');
      // `absent` after a download this box was following, not cancelled by it: the server was restarted, or the files were deleted.
      if (status.state === 'absent' && stopped) setNotice({ kind: 'downloadStopped' });
      if (status.state === 'ready') setNotice({ kind: 'modelReady' });
      else if (status.state === 'failed') setNotice({ kind: 'failed', message: status.error });
    },
    [setPhase],
  );

  /** Follows the download until it ends. */
  const follow = useCallback(
    (status: VoiceModelStatus) => {
      if (status.state !== 'downloading') {
        settle(status);
        return;
      }
      setModel(status);
      setPhase('downloading');
      if (stopWatching.current !== null) return;
      stopWatching.current = watchVoiceModel((next) => {
        if (!alive.current) return;
        if (next.state === 'downloading') {
          setModel(next);
          return;
        }
        unwatch();
        // Only a download this box was following ends in a notice (a cancel has set the phase already).
        if (phaseRef.current === 'downloading') settle(next, true);
      });
    },
    [setPhase, settle, unwatch],
  );

  /** The model is not usable: what to show for its state (`ready` is not an answer here). */
  const needModel = useCallback(
    (status: VoiceModelStatus) => {
      if (status.state === 'downloading') follow(status);
      else {
        setModel(status);
        setPhase('consent');
      }
    },
    [follow, setPhase],
  );

  /** One request for the text. `retry` is when the model turned out to be there after all (a delete raced a fetch): the same audio goes once more. */
  const attempt = useCallback(
    async (pcm: Uint8Array, mayRetry: boolean): Promise<'done' | 'retry'> => {
      const controller = new AbortController();
      abort.current = controller;
      try {
        const text = (await transcribe(pcm, controller.signal)).trim();
        if (controller.signal.aborted || !alive.current) return 'done';
        setPhase('idle');
        if (text === '') setNotice({ kind: 'empty' });
        else onTextRef.current(text);
      } catch (e) {
        if (controller.signal.aborted || !alive.current) return 'done';
        const code = e instanceof ApiError ? e.code : undefined;
        if (code === 'voice_cancelled') {
          // Not this box's own cancel (that aborted the request, above): the server stopped it (it is shutting down, say).
          setPhase('idle');
          setNotice({ kind: 'interrupted' });
        } else if (code === 'voice_model_invalid') {
          setPhase('idle');
          setNotice({ kind: 'invalid' });
        } else if (code === 'voice_model_missing') {
          try {
            const status = await getVoiceModel();
            if (controller.signal.aborted || !alive.current) return 'done';
            if (status.state === 'ready' && mayRetry) return 'retry';
            if (status.state === 'ready') {
              setPhase('idle');
              setNotice({ kind: 'failed', message: messageOf(e) });
            } else needModel(status);
          } catch (again) {
            if (!alive.current) return 'done';
            setPhase('idle');
            setNotice({ kind: 'failed', message: messageOf(again) });
          }
        } else {
          setPhase('idle');
          setNotice({ kind: 'failed', message: messageOf(e) });
        }
      } finally {
        if (abort.current === controller) abort.current = null;
      }
      return 'done';
    },
    [needModel, setPhase],
  );

  const run = useCallback(
    async (pcm: Uint8Array): Promise<void> => {
      if ((await attempt(pcm, true)) === 'retry' && alive.current && phaseRef.current === 'transcribing') await attempt(pcm, false);
    },
    [attempt],
  );

  const finish = useCallback(async () => {
    const rec = recording.current;
    if (rec === null || phaseRef.current !== 'recording') return;
    recording.current = null;
    clearClock();
    setLevel(0);
    setPhase('transcribing');
    const pcm = await rec.stop();
    // The ref moved while the await ran (a cancel, or the box going away).
    if (!alive.current || (phaseRef.current as VoicePhase) !== 'transcribing') return;
    if (pcm.length < MIN_PCM_BYTES) {
      // Stopped at once: nothing to hear, nothing to send (an empty body would be a 400 in English).
      setPhase('idle');
      setNotice({ kind: 'empty' });
      return;
    }
    await run(pcm);
  }, [clearClock, run, setPhase]);

  const record = useCallback(async (gen: number) => {
    let lastLevel = 0;
    try {
      const rec = await startRecording({
        onLevel: (l) => {
          const now = Date.now();
          if (now - lastLevel < LEVEL_INTERVAL_MS) return;
          lastLevel = now;
          setLevel(l);
        },
      });
      if (!alive.current || gen !== startGen.current) {
        rec.cancel();
        return;
      }
      recording.current = rec;
      const startedAt = Date.now();
      setElapsed(0);
      setLevel(0);
      setPhase('recording');
      tick.current = setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 250);
      limit.current = setTimeout(() => void finish(), VOICE_MAX_SECONDS * 1000);
    } catch (e) {
      if (!alive.current || gen !== startGen.current) return;
      setPhase('idle');
      setNotice(micNotice(e));
    }
  }, [finish, setPhase]);

  const begin = useCallback(async () => {
    setNotice(null);
    if (!canRecord()) {
      setNotice({ kind: 'unavailable' });
      return;
    }
    // Another box has the microphone: this one waits for it to be let go (the button says so).
    if (!claimVoice(holderId)) return;
    const gen = ++startGen.current;
    setPhase('starting');
    let status: VoiceModelStatus;
    try {
      status = await getVoiceModel();
    } catch (e) {
      if (!alive.current || gen !== startGen.current) return;
      setPhase('idle');
      setNotice({ kind: 'failed', message: messageOf(e) });
      return;
    }
    if (!alive.current || gen !== startGen.current) return;
    if (status.state === 'ready') await record(gen);
    else needModel(status);
  }, [holderId, needModel, record, setPhase]);

  /** `becauseHidden`: the box went out of reach, not the reader's doing, so the line above the box says it was cancelled. */
  const discard = useCallback(
    (becauseHidden = false) => {
      if (phaseRef.current === 'starting') {
        // Given up before the microphone came: whatever comes later is let go (`record`).
        startGen.current++;
        setPhase('idle');
        if (becauseHidden) setNotice({ kind: 'cancelled' });
        return;
      }
      if (phaseRef.current !== 'recording') return;
      clearClock();
      recording.current?.cancel();
      recording.current = null;
      setLevel(0);
      setPhase('idle');
      if (becauseHidden) setNotice({ kind: 'cancelled' });
    },
    [clearClock, setPhase],
  );

  const toggle = useCallback(() => {
    if (phaseRef.current === 'recording') void finish();
    else if (phaseRef.current === 'starting') discard();
    else if (phaseRef.current === 'idle') void begin();
  }, [begin, discard, finish]);

  const cancelTranscribing = useCallback(() => {
    if (phaseRef.current !== 'transcribing') return;
    abort.current?.abort();
    abort.current = null;
    setPhase('idle');
  }, [setPhase]);

  const accept = useCallback(() => {
    if (phaseRef.current !== 'consent') return;
    setPhase('downloading');
    const pending = startVoiceModel();
    startPending.current = pending.catch(() => undefined);
    pending.then(
      (status) => {
        if (alive.current && phaseRef.current === 'downloading') follow(status);
      },
      (e) => {
        if (!alive.current) return;
        setPhase('idle');
        setNotice({ kind: 'failed', message: messageOf(e) });
      },
    );
  }, [follow, setPhase]);

  const decline = useCallback(() => {
    if (phaseRef.current !== 'consent') return;
    setPhase('idle');
  }, [setPhase]);

  const cancelDownload = useCallback(() => {
    if (phaseRef.current !== 'downloading') return;
    unwatch();
    setPhase('idle');
    const posted = startPending.current ?? Promise.resolve();
    startPending.current = null;
    posted.then(deleteVoiceModel).then(
      (status) => alive.current && setModel(status),
      (e) => alive.current && setNotice({ kind: 'failed', message: messageOf(e) }),
    );
  }, [setPhase, unwatch]);

  // Esc throws the recording away, ahead of the rest of the page (the interrupt, the panels): only while recording, and not when a
  // dialog is up or an IME composition is being confirmed.
  useEffect(() => {
    if (phase !== 'recording' && phase !== 'starting') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (isModalDialogOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      discard(false);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [phase, discard]);

  const dismissNotice = useCallback(() => setNotice(null), []);
  return { phase, level, elapsed, notice, dismissNotice, model, heldElsewhere, toggle, discard, cancelTranscribing, accept, decline, cancelDownload };
}

// @vitest-environment happy-dom
//
// Voice input in the message box (docs/design.md §82): the button's states, the Esc that throws a recording away, the stop at three
// minutes, the text going in at the caret, the question before the model is fetched, and the lines above the box. The
// microphone and the server are stand-ins.

import { act, createElement, Fragment } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { VoiceModelStatus } from '../../api/voice';
import { readDraft, resetDrafts } from '../../lib/chatDrafts';
import { initialChatState } from '../../lib/claudeChat';
import { useSidebarCardEscape } from '../../lib/sidebarCard';
import { isMac } from '../../lib/platform';
import { COMPOSER_SELECTOR } from '../../lib/voiceShortcut';
import { useAppStore } from '../../store';
import { ChatComposer } from './ChatComposer';

const mocks = vi.hoisted(() => ({
  canRecord: vi.fn(() => true),
  startRecording: vi.fn(),
  getVoiceModel: vi.fn(),
  startVoiceModel: vi.fn(),
  deleteVoiceModel: vi.fn(),
  transcribe: vi.fn(),
  watchVoiceModel: vi.fn(),
}));
vi.mock('../../lib/voiceRecorder', () => ({ canRecord: mocks.canRecord, startRecording: mocks.startRecording }));
vi.mock('../../api/voice', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/voice')>()),
  getVoiceModel: mocks.getVoiceModel,
  startVoiceModel: mocks.startVoiceModel,
  deleteVoiceModel: mocks.deleteVoiceModel,
  transcribe: mocks.transcribe,
  watchVoiceModel: mocks.watchVoiceModel,
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SELECTS = { chat: initialChatState(), model: 'opus' as const, effort: 'medium' as const, mode: 'auto' as const, onModel: vi.fn(), onEffort: vi.fn(), onMode: vi.fn() };
const READY: VoiceModelStatus = { state: 'ready', model: 'Whisper large-v3-turbo Q8_0' };

let container: HTMLDivElement;
let root: Root;
let recording: { stop: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> };

beforeEach(() => {
  localStorage.clear();
  resetDrafts();
  useAppStore.setState({ chatCmdEnterToSend: false, language: 'en' });
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.canRecord.mockReturnValue(true);
  recording = { stop: vi.fn(() => Promise.resolve(new Uint8Array(32000))), cancel: vi.fn() };
  mocks.startRecording.mockImplementation(() => Promise.resolve(recording));
  mocks.getVoiceModel.mockResolvedValue(READY);
  mocks.transcribe.mockResolvedValue('spoken');
  mocks.watchVoiceModel.mockReturnValue(() => undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  container.remove();
});

function render(props: { draftKey?: string; asking?: ReactNode; history?: () => readonly string[] } = {}) {
  act(() => root.render(createElement(ChatComposer, { ...SELECTS, busy: false, ready: true, onSend: vi.fn(() => true), onInterrupt: vi.fn(), ...props })));
}
const textarea = () => container.querySelector('textarea') as HTMLTextAreaElement;
const mic = () => container.querySelector('button[aria-label="Voice input"]') as HTMLButtonElement;
const strip = (id: string) => container.querySelector(`[data-testid="${id}"]`);
const buttonNamed = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name) as HTMLButtonElement | undefined;

function type(text: string, caret = text.length) {
  const ta = textarea();
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, text);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.setSelectionRange(caret, caret);
  });
  return ta;
}
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}
async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
  await flush();
}
/** The mic pressed, the model there, the recording started. */
async function startRecordingNow() {
  await click(mic());
  expect(strip('voice-recording')).not.toBeNull();
}
function key(init: KeyboardEventInit, target: EventTarget = textarea()) {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(e);
  });
  return e;
}
const shortcut = (): KeyboardEventInit => ({ code: 'Space', key: ' ', shiftKey: true, metaKey: isMac, ctrlKey: !isMac });

describe('voice input button', () => {
  it('records while pressed and turns the audio into text when pressed again', async () => {
    let finish: (text: string) => void = () => undefined;
    mocks.transcribe.mockImplementation(() => new Promise<string>((resolve) => (finish = resolve)));
    render();
    expect(mic().getAttribute('aria-pressed')).toBe('false');
    await startRecordingNow();
    expect(mic().getAttribute('aria-pressed')).toBe('true');
    expect(container.textContent).toContain('Esc to cancel');
    expect(container.textContent).toContain('0:00');

    await click(mic());
    expect(strip('voice-transcribing')?.textContent).toContain('Turning it into text…');
    expect(recording.stop).toHaveBeenCalled();
    expect(mocks.transcribe.mock.calls[0]![0]).toBeInstanceOf(Uint8Array);
    expect(mic().getAttribute('aria-pressed')).toBe('false');

    await act(async () => finish(' hello '));
    await flush();
    expect(strip('voice-transcribing')).toBeNull();
    expect(textarea().value).toBe('hello');
  });

  it('puts the text at the caret as it is when the text arrives, adding nothing around it, and the draft follows', async () => {
    render({ draftKey: 'session:chat' });
    type('hello world', 5);
    await startRecordingNow();
    // The box changes while the reader speaks.
    type('abc def', 3);
    await click(mic());
    expect(textarea().value).toBe('abcspoken def');
    expect(readDraft('session:chat')?.text).toBe('abcspoken def');
    // The caret is after the new text, and the box has the focus (the button had it).
    expect(textarea().selectionStart).toBe('abcspoken'.length);
    expect(document.activeElement).toBe(textarea());
  });

  // docs/design.md §110: an edit ends going back through earlier input, and the draft is dropped.
  it('ends going back through earlier input: the spoken text goes after the message that was shown, and the draft is gone', async () => {
    render({ draftKey: 'session:chat', history: () => ['earlier'] });
    type('draft', 0);
    await startRecordingNow();
    key({ key: 'ArrowUp' });
    expect(textarea().value).toBe('earlier');
    await click(mic());
    expect(textarea().value).toBe('earlierspoken');
    expect(readDraft('session:chat')?.text).toBe('earlierspoken');
    // Not going back any more: Down is the browser's.
    expect(key({ key: 'ArrowDown' }).defaultPrevented).toBe(false);
    expect(textarea().value).toBe('earlierspoken');
  });

  it('replaces the selection', async () => {
    render();
    const ta = type('one two three');
    act(() => ta.setSelectionRange(4, 7));
    await startRecordingNow();
    await click(mic());
    expect(ta.value).toBe('one spoken three');
  });

  it('says so when nothing was heard', async () => {
    mocks.transcribe.mockResolvedValue('  ');
    render();
    await startRecordingNow();
    await click(mic());
    expect(container.textContent).toContain('No speech was heard');
    expect(textarea().value).toBe('');
  });

  it('throws the recording away on Esc, ahead of everything else, and does not turn it into text', async () => {
    render();
    await startRecordingNow();
    const reached = vi.fn();
    document.addEventListener('keydown', reached);
    const e = key({ key: 'Escape' });
    document.removeEventListener('keydown', reached);
    expect(e.defaultPrevented).toBe(true);
    expect(reached).not.toHaveBeenCalled();
    expect(recording.cancel).toHaveBeenCalled();
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(strip('voice-recording')).toBeNull();
    expect(mic().getAttribute('aria-pressed')).toBe('false');
    // And Esc is the page's again.
    const later = vi.fn();
    document.addEventListener('keydown', later);
    key({ key: 'Escape' });
    document.removeEventListener('keydown', later);
    expect(later).toHaveBeenCalled();
  });

  it('leaves Esc to a dialog that is open and to an IME composition', async () => {
    render();
    await startRecordingNow();
    key({ key: 'Escape', isComposing: true });
    expect(recording.cancel).not.toHaveBeenCalled();
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    key({ key: 'Escape' });
    expect(recording.cancel).not.toHaveBeenCalled();
    dialog.remove();
    key({ key: 'Escape' });
    expect(recording.cancel).toHaveBeenCalled();
  });

  it('stops at three minutes and turns the audio into text', async () => {
    vi.useFakeTimers();
    render();
    await act(async () => {
      mic().click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(strip('voice-recording')).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(179_000);
    });
    expect(container.textContent).toContain('2:59');
    expect(mocks.transcribe).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(recording.stop).toHaveBeenCalled();
    expect(mocks.transcribe).toHaveBeenCalledTimes(1);
    expect(textarea().value).toBe('spoken');
  });

  it('aborts the request when the wait is cancelled, and puts nothing in', async () => {
    let signal: AbortSignal | undefined;
    let finish: (text: string) => void = () => undefined;
    mocks.transcribe.mockImplementation((_pcm: Uint8Array, s: AbortSignal) => {
      signal = s;
      return new Promise<string>((resolve) => (finish = resolve));
    });
    render();
    await startRecordingNow();
    await click(mic());
    expect(signal?.aborted).toBe(false);
    await click(buttonNamed('Cancel')!);
    expect(signal?.aborted).toBe(true);
    expect(strip('voice-transcribing')).toBeNull();
    await act(async () => finish('late'));
    await flush();
    expect(textarea().value).toBe('');
  });

  it('lets the microphone go and cuts the request when the box goes away', async () => {
    let signal: AbortSignal | undefined;
    mocks.transcribe.mockImplementation((_pcm: Uint8Array, s: AbortSignal) => {
      signal = s;
      return new Promise<string>(() => undefined);
    });
    render();
    await startRecordingNow();
    act(() => root.unmount());
    expect(recording.cancel).toHaveBeenCalled();
    root = createRoot(container);
    render();
    await startRecordingNow();
    await click(mic());
    act(() => root.unmount());
    expect(signal?.aborted).toBe(true);
    root = createRoot(container);
  });

  it('is started and stopped by the shortcut, which puts the focus in the box', async () => {
    render();
    document.body.focus();
    expect(document.activeElement).not.toBe(textarea());
    const first = key(shortcut(), document.body);
    expect(first.defaultPrevented).toBe(true);
    await flush();
    expect(document.activeElement).toBe(textarea());
    expect(mocks.startRecording).toHaveBeenCalledTimes(1);
    expect(strip('voice-recording')).not.toBeNull();
    key(shortcut());
    await flush();
    expect(recording.stop).toHaveBeenCalled();
    expect(textarea().value).toBe('spoken');
  });

  it('does not start from the shortcut while a question takes the box (docs/design.md §87)', async () => {
    render({ asking: createElement('div') });
    document.body.focus();
    const e = key(shortcut(), document.body);
    await flush();
    expect(e.defaultPrevented).toBe(false);
    expect(mocks.startRecording).not.toHaveBeenCalled();
    expect(strip('voice-recording')).toBeNull();
  });

  it('throws a recording away when a question comes', async () => {
    render();
    await startRecordingNow();
    render({ asking: createElement('div') });
    await flush();
    expect(recording.cancel).toHaveBeenCalled();
    expect(strip('voice-recording')).toBeNull();
  });

  it('is heard by the box with the focus, or else the first one on screen', async () => {
    const other = document.createElement('div');
    other.setAttribute(COMPOSER_SELECTOR.slice(1, -1), '');
    other.getClientRects = () => [{}] as unknown as DOMRectList;
    other.innerHTML = '<textarea></textarea>';
    document.body.prepend(other);
    render();
    // Both are "on screen" (the stand-in has a rectangle, ours has none in happy-dom): the other one is first.
    document.body.focus();
    key(shortcut(), document.body);
    await flush();
    expect(mocks.startRecording).not.toHaveBeenCalled();
    // The focus in ours decides.
    textarea().focus();
    key(shortcut());
    await flush();
    expect(mocks.startRecording).toHaveBeenCalledTimes(1);
    other.remove();
  });

  it('is not heard while a dialog is open or for another key', async () => {
    render();
    key({ code: 'Space', key: ' ', shiftKey: true });
    key({ code: 'KeyA', shiftKey: true, metaKey: isMac, ctrlKey: !isMac });
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    key(shortcut());
    dialog.remove();
    await flush();
    expect(mocks.startRecording).not.toHaveBeenCalled();
  });
});

describe('voice input model', () => {
  const ABSENT: VoiceModelStatus = { state: 'absent', total: 875_073_173, model: 'Whisper large-v3-turbo Q8_0' };

  it('asks before fetching, fetches after yes and shows the progress; the recording is not started by itself', async () => {
    mocks.getVoiceModel.mockResolvedValue(ABSENT);
    let emit: (s: VoiceModelStatus) => void = () => undefined;
    mocks.watchVoiceModel.mockImplementation((cb: (s: VoiceModelStatus) => void) => {
      emit = cb;
      return () => undefined;
    });
    mocks.startVoiceModel.mockResolvedValue({ state: 'downloading', received: 0, total: 100, model: 'Whisper large-v3-turbo Q8_0' });
    render();
    await click(mic());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Fetch the voice input model?');
    expect(document.body.textContent).toContain('about 870MB');
    expect(document.body.textContent).toContain('Model: Whisper large-v3-turbo Q8_0');
    expect(mocks.startVoiceModel).not.toHaveBeenCalled();
    expect(mocks.startRecording).not.toHaveBeenCalled();

    await click(buttonNamed('Fetch')!);
    expect(mocks.startVoiceModel).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(strip('voice-downloading')?.textContent).toContain('0%');
    act(() => emit({ state: 'downloading', received: 37, total: 100, model: 'Whisper large-v3-turbo Q8_0' }));
    expect(strip('voice-downloading')?.textContent).toContain('37%');
    act(() => emit({ state: 'ready', model: 'Whisper large-v3-turbo Q8_0' }));
    expect(strip('voice-downloading')).toBeNull();
    expect(container.textContent).toContain('The model is ready. Press the microphone to speak');
    expect(mocks.startRecording).not.toHaveBeenCalled();

    mocks.getVoiceModel.mockResolvedValue(READY);
    await click(mic());
    expect(strip('voice-recording')).not.toBeNull();
  });

  it('names the model in the Japanese question, without a space after the colon', async () => {
    useAppStore.setState({ language: 'ja' });
    mocks.getVoiceModel.mockResolvedValue(ABSENT);
    render();
    await click(document.querySelector('button[aria-label="音声入力"]') as HTMLElement);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('モデル：Whisper large-v3-turbo Q8_0');
  });

  it('fetches nothing when the question is declined', async () => {
    mocks.getVoiceModel.mockResolvedValue(ABSENT);
    render();
    await click(mic());
    await click(buttonNamed('Cancel')!);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.startVoiceModel).not.toHaveBeenCalled();
    expect(mic().getAttribute('aria-disabled')).toBe('false');
  });

  it('tells what failed last time in the question, and a failed fetch above the box', async () => {
    mocks.getVoiceModel.mockResolvedValue({ state: 'failed', error: 'sha256 mismatch', model: 'Whisper large-v3-turbo Q8_0' });
    let emit: (s: VoiceModelStatus) => void = () => undefined;
    mocks.watchVoiceModel.mockImplementation((cb: (s: VoiceModelStatus) => void) => {
      emit = cb;
      return () => undefined;
    });
    mocks.startVoiceModel.mockResolvedValue({ state: 'downloading', received: 1, total: 100, model: 'Whisper large-v3-turbo Q8_0' });
    render();
    await click(mic());
    expect(document.body.textContent).toContain('The last fetch failed: sha256 mismatch');
    await click(buttonNamed('Fetch')!);
    act(() => emit({ state: 'failed', error: 'network down', model: 'Whisper large-v3-turbo Q8_0' }));
    expect(container.textContent).toContain('Voice input failed: network down');
  });

  it('cancels a download in progress by deleting what came', async () => {
    mocks.getVoiceModel.mockResolvedValue({ state: 'downloading', received: 10, total: 100, model: 'Whisper large-v3-turbo Q8_0' });
    mocks.deleteVoiceModel.mockResolvedValue({ state: 'absent', total: 100, model: 'Whisper large-v3-turbo Q8_0' });
    render();
    await click(mic());
    expect(strip('voice-downloading')?.textContent).toContain('10%');
    await click(buttonNamed('Cancel')!);
    expect(mocks.deleteVoiceModel).toHaveBeenCalled();
    expect(strip('voice-downloading')).toBeNull();
  });

  it('asks again and sends the same audio once more when the model was there after all', async () => {
    mocks.transcribe.mockRejectedValueOnce(new ApiError(409, 'missing', undefined, undefined, undefined, undefined, 'voice_model_missing')).mockResolvedValueOnce('second try');
    render();
    await startRecordingNow();
    mocks.getVoiceModel.mockClear();
    await click(mic());
    expect(mocks.getVoiceModel).toHaveBeenCalledTimes(1);
    expect(mocks.transcribe).toHaveBeenCalledTimes(2);
    expect(mocks.transcribe.mock.calls[1]![0]).toBe(mocks.transcribe.mock.calls[0]![0]);
    expect(textarea().value).toBe('second try');
  });

  it('asks about the fetch when the model is really gone', async () => {
    mocks.transcribe.mockRejectedValue(new ApiError(409, 'missing', undefined, undefined, undefined, undefined, 'voice_model_missing'));
    render();
    await startRecordingNow();
    mocks.getVoiceModel.mockResolvedValue({ state: 'absent', total: 1, model: 'Whisper large-v3-turbo Q8_0' });
    await click(mic());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Fetch the voice input model?');
    expect(mocks.transcribe).toHaveBeenCalledTimes(1);
  });

  it('tells that a damaged model was deleted', async () => {
    mocks.transcribe.mockRejectedValue(new ApiError(409, 'invalid', undefined, undefined, undefined, undefined, 'voice_model_invalid'));
    render();
    await startRecordingNow();
    await click(mic());
    expect(container.textContent).toContain('The model file was damaged and has been deleted');
  });
});

describe('voice input refusals', () => {
  it('tells where to allow the microphone when it is refused, and the line can be closed', async () => {
    mocks.startRecording.mockRejectedValue(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    render();
    await click(mic());
    const note = strip('voice-notice');
    expect(note?.textContent).toContain('Allow serpiff in System Settings → Privacy & Security → Microphone');
    expect(mic().getAttribute('aria-pressed')).toBe('false');
    await click(container.querySelector('button[aria-label="Close"]') as HTMLElement);
    expect(container.textContent).not.toContain('Allow serpiff');
  });

  it('says when there is no microphone and when the page cannot record at all', async () => {
    mocks.startRecording.mockRejectedValue(Object.assign(new Error('none'), { name: 'NotFoundError' }));
    render();
    await click(mic());
    expect(container.textContent).toContain('No microphone was found');
    mocks.canRecord.mockReturnValue(false);
    await click(mic());
    expect(container.textContent).toContain('The microphone can\'t be used on this page');
    expect(mocks.getVoiceModel).toHaveBeenCalledTimes(1);
  });

  it('shows another failure with its message', async () => {
    mocks.transcribe.mockRejectedValue(new ApiError(500, 'inference blew up'));
    render();
    await startRecordingNow();
    await click(mic());
    expect(container.textContent).toContain('Voice input failed: inference blew up');
  });

  it('says so when the server cancelled it, which this box did not ask for', async () => {
    mocks.transcribe.mockRejectedValue(new ApiError(409, 'cancelled', undefined, undefined, undefined, undefined, 'voice_cancelled'));
    render();
    await startRecordingNow();
    await click(mic());
    expect(strip('voice-notice')?.textContent).toContain('Turning it into text was stopped');
    expect(strip('voice-transcribing')).toBeNull();
  });
});

describe('voice input, one at a time and the edges', () => {
  it('does not send audio shorter than 0.1 s, and says nothing was heard', async () => {
    recording.stop.mockResolvedValue(new Uint8Array(3198));
    render();
    await startRecordingNow();
    await click(mic());
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(strip('voice-notice')?.textContent).toContain('No speech was heard');
    expect(strip('voice-transcribing')).toBeNull();
  });

  it('gives the start up on Esc or on the button while the microphone is awaited, and lets the microphone go when it comes', async () => {
    let grant: (r: typeof recording) => void = () => undefined;
    mocks.startRecording.mockImplementation(() => new Promise((resolve) => (grant = resolve)));
    render();
    await click(mic());
    expect(mic().getAttribute('aria-busy')).toBe('true');
    key({ key: 'Escape' });
    await flush();
    expect(mic().getAttribute('aria-busy')).toBe('false');
    await act(async () => grant(recording));
    expect(recording.cancel).toHaveBeenCalled();
    expect(strip('voice-recording')).toBeNull();

    recording.cancel.mockClear();
    await click(mic());
    await click(mic());
    await act(async () => grant(recording));
    expect(recording.cancel).toHaveBeenCalled();
    expect(strip('voice-recording')).toBeNull();
  });

  it('lets only one box record: the other button cannot start and the key stops the one that records', async () => {
    const second = document.createElement('div');
    document.body.appendChild(second);
    const root2 = createRoot(second);
    const props = { ...SELECTS, busy: false, ready: true, onSend: vi.fn(() => true), onInterrupt: vi.fn() };
    render();
    act(() => root2.render(createElement(ChatComposer, props)));
    await startRecordingNow();
    const mic2 = second.querySelector('button[aria-label="Voice input"]') as HTMLButtonElement;
    expect(mic2.getAttribute('aria-disabled')).toBe('true');
    await click(mic2);
    expect(mocks.startRecording).toHaveBeenCalledTimes(1);
    // Esc discards the recording of the first box only; then the second can start.
    key({ key: 'Escape' });
    expect(recording.cancel).toHaveBeenCalledTimes(1);
    expect(mic2.getAttribute('aria-disabled')).toBe('false');
    act(() => root2.unmount());
    second.remove();
  });

  it('keeps Esc for the recording when the sidebar card would take it, and gives it back after', async () => {
    const close = vi.fn();
    function Card() {
      useSidebarCardEscape(true, close);
      return null;
    }
    act(() => root.render(createElement(Fragment, null, createElement(Card), createElement(ChatComposer, { ...SELECTS, busy: false, ready: true, onSend: vi.fn(() => true), onInterrupt: vi.fn() }))));
    await startRecordingNow();
    key({ key: 'Escape' }, document.body);
    expect(recording.cancel).toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    key({ key: 'Escape' }, document.body);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('throws the recording away when its box is covered or hidden', async () => {
    const wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    wrapper.appendChild(container);
    // The box has a rectangle in this stand-in, as it does on screen.
    const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
    render();
    await startRecordingNow();
    wrapper.setAttribute('data-covered', '');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(recording.cancel).toHaveBeenCalled();
    expect(strip('voice-recording')).toBeNull();
    expect(strip('voice-notice')?.textContent).toContain('Recording was cancelled');
    rects.mockRestore();
    document.body.appendChild(container);
    wrapper.remove();
  });

  it('waits for an IME composition to end before putting the text in', async () => {
    render();
    const ta = type('ab');
    await startRecordingNow();
    act(() => {
      ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    await click(mic());
    expect(ta.value).toBe('ab');
    act(() => {
      ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(ta.value).toBe('abspoken');
  });

  it('puts the focus back in the box when the wait is cancelled', async () => {
    mocks.transcribe.mockImplementation(() => new Promise<string>(() => undefined));
    render();
    await startRecordingNow();
    await click(mic());
    await click(buttonNamed('Cancel')!);
    expect(document.activeElement).toBe(textarea());
  });

  it('sends the cancel of a download after the request that began it', async () => {
    mocks.getVoiceModel.mockResolvedValue({ state: 'absent', total: 1, model: 'Whisper large-v3-turbo Q8_0' });
    let answerPost: (s: VoiceModelStatus) => void = () => undefined;
    mocks.startVoiceModel.mockImplementation(() => new Promise((resolve) => (answerPost = resolve)));
    mocks.deleteVoiceModel.mockResolvedValue({ state: 'absent', total: 1, model: 'Whisper large-v3-turbo Q8_0' });
    render();
    await click(mic());
    await click(buttonNamed('Fetch')!);
    await click(buttonNamed('Cancel')!);
    await flush();
    expect(mocks.deleteVoiceModel).not.toHaveBeenCalled();
    await act(async () => answerPost({ state: 'downloading', received: 0, total: 1, model: 'Whisper large-v3-turbo Q8_0' }));
    await flush();
    expect(mocks.deleteVoiceModel).toHaveBeenCalledTimes(1);
  });

  it('gives the recording up when the box went out of reach while the microphone was awaited', async () => {
    const wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    wrapper.appendChild(container);
    const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
    let grant: (r: typeof recording) => void = () => undefined;
    mocks.startRecording.mockImplementation(() => new Promise((resolve) => (grant = resolve)));
    render();
    await click(mic());
    expect(mic().getAttribute('aria-busy')).toBe('true');
    wrapper.setAttribute('data-covered', '');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(mic().getAttribute('aria-busy')).toBe('false');
    await act(async () => grant(recording));
    expect(recording.cancel).toHaveBeenCalled();
    expect(strip('voice-recording')).toBeNull();
    rects.mockRestore();
    document.body.appendChild(container);
    wrapper.remove();
  });

  it('looks at the box when the watch begins, and only at changes on the box or above it', async () => {
    const wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    wrapper.appendChild(container);
    let reachable = true;
    const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(() => (reachable ? ([{}] as unknown as DOMRectList) : ([] as unknown as DOMRectList)));
    render();
    await startRecordingNow();
    // A change elsewhere (the text area's height) does not look: the box is out of reach, but nothing says so yet.
    reachable = false;
    act(() => {
      textarea().style.height = '40px';
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(strip('voice-recording')).not.toBeNull();
    // A change above it does.
    act(() => wrapper.setAttribute('aria-hidden', 'true'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(strip('voice-recording')).toBeNull();
    rects.mockRestore();
    document.body.appendChild(container);
    wrapper.remove();
  });

  it('says why the button cannot be pressed while another box holds the microphone', async () => {
    const second = document.createElement('div');
    document.body.appendChild(second);
    const root2 = createRoot(second);
    render();
    act(() => root2.render(createElement(ChatComposer, { ...SELECTS, busy: false, ready: true, onSend: vi.fn(() => true), onInterrupt: vi.fn() })));
    await startRecordingNow();
    const mic2 = second.querySelector('button[aria-label="Voice input"]') as HTMLButtonElement;
    expect(mic2.title).toContain('Another message box');
    act(() => root2.unmount());
    second.remove();
  });

  it('says the download stopped when the model is absent again without this box cancelling', async () => {
    mocks.getVoiceModel.mockResolvedValue({ state: 'downloading', received: 10, total: 100, model: 'Whisper large-v3-turbo Q8_0' });
    let emit: (s: VoiceModelStatus) => void = () => undefined;
    mocks.watchVoiceModel.mockImplementation((cb: (s: VoiceModelStatus) => void) => {
      emit = cb;
      return () => undefined;
    });
    render();
    await click(mic());
    act(() => emit({ state: 'absent', total: 100, model: 'Whisper large-v3-turbo Q8_0' }));
    expect(strip('voice-downloading')).toBeNull();
    expect(strip('voice-notice')?.textContent).toContain('The model download stopped');
  });
});

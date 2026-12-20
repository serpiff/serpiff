// @vitest-environment happy-dom
// Asking a worktree's chat to send its notes (docs/design.md §103 「送る」): the request, its answer, the two reasons for a refusal, and the time it waits.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAppStore } from '../store';
import { NOTE_SEND_TIMEOUT_MS, sendDevelopNotes } from './worktreeNotesSend';
import { addNote, getNotes, resetNotes } from './worktreeNotesStore';

let unregister: (() => void)[] = [];
const receiver = (sessionId = 3) => unregister.push(useAppStore.getState().registerDevelopNoteReceiver(sessionId));

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  resetNotes();
  useAppStore.setState({ developNoteSend: null, developNoteSendFailed: {}, developNoteReceivers: {}, developDiffOpen: false, developSessionId: null });
});
afterEach(() => {
  unregister.forEach((f) => f());
  unregister = [];
  vi.useRealTimers();
  localStorage.clear();
  resetNotes();
});

const add = (body: string) => addNote(3, { path: 'a.ts', side: 'right', line: 1, startLine: null, range: 'branch', body, quote: ['x'] })!;

describe('sendDevelopNotes', () => {
  it('asks for nothing without notes', () => {
    receiver();
    sendDevelopNotes(3);
    expect(useAppStore.getState().developNoteSend).toBeNull();
  });

  it('asks the chat for the message with every note, in order', () => {
    receiver();
    const a = add('one');
    const b = add('two');
    sendDevelopNotes(3);
    const request = useAppStore.getState().developNoteSend;
    expect(request).toMatchObject({ sessionId: 3, ids: [a.id, b.id] });
    expect(request?.text.startsWith('Notes on the working tree:\n\n1. a.ts:1')).toBe(true);
    // Sending does not take the notes: the chat does, once it has accepted the message.
    expect(getNotes(3)).toHaveLength(2);
  });

  it('closes the changes of that worktree once the notes are taken, and only then', () => {
    receiver();
    add('one');
    useAppStore.setState({ developSessionId: 3, developDiffOpen: true });
    sendDevelopNotes(3);
    useAppStore.getState().finishDevelopNoteSend(useAppStore.getState().developNoteSend!.nonce, 'disconnected');
    expect(useAppStore.getState().developDiffOpen).toBe(true);
    sendDevelopNotes(3);
    useAppStore.setState({ developSessionId: 4 });
    useAppStore.getState().finishDevelopNoteSend(useAppStore.getState().developNoteSend!.nonce, null);
    expect(useAppStore.getState().developDiffOpen).toBe(true);
    useAppStore.setState({ developSessionId: 3 });
    sendDevelopNotes(3);
    useAppStore.getState().finishDevelopNoteSend(useAppStore.getState().developNoteSend!.nonce, null);
    expect(useAppStore.getState().developDiffOpen).toBe(false);
  });

  it('is answered once: a taken request leaves no failure, a refused one says why', () => {
    receiver();
    add('one');
    sendDevelopNotes(3);
    const first = useAppStore.getState().developNoteSend!.nonce;
    useAppStore.getState().finishDevelopNoteSend(first, null);
    expect(useAppStore.getState()).toMatchObject({ developNoteSend: null, developNoteSendFailed: {} });
    sendDevelopNotes(3);
    const second = useAppStore.getState().developNoteSend!.nonce;
    expect(second).toBeGreaterThan(first);
    useAppStore.getState().finishDevelopNoteSend(second, 'disconnected');
    expect(useAppStore.getState()).toMatchObject({ developNoteSend: null, developNoteSendFailed: { 3: 'disconnected' } });
    // A new request of that worktree clears its own failure.
    sendDevelopNotes(3);
    expect(useAppStore.getState().developNoteSendFailed).toEqual({});
  });

  it('is refused at once, not after a wait, when no chat of the worktree is open', () => {
    add('one');
    sendDevelopNotes(3);
    expect(useAppStore.getState()).toMatchObject({ developNoteSend: null, developNoteSendFailed: { 3: 'no_chat' } });
    expect(getNotes(3)).toHaveLength(1);
  });

  it('sets the timer for the accepted request only, and returns its nonce', () => {
    add('one');
    // (The notes' own write-out timer is not the send's.)
    vi.clearAllTimers();
    sendDevelopNotes(3);
    // Refused at once: nothing waits.
    expect(vi.getTimerCount()).toBe(0);
    receiver();
    sendDevelopNotes(3);
    expect(vi.getTimerCount()).toBe(1);
    const accepted = useAppStore.getState().requestDevelopNoteSend({ sessionId: 3, text: 't', ids: [] });
    expect(accepted).toBe(useAppStore.getState().developNoteSend?.nonce);
    expect(useAppStore.getState().requestDevelopNoteSend({ sessionId: 4, text: 't', ids: [] })).toBeNull();
  });

  it('gives back another worktree\'s pending request as refused when it overwrites it', () => {
    receiver(3);
    receiver(4);
    useAppStore.getState().requestDevelopNoteSend({ sessionId: 3, text: 'a', ids: [] });
    useAppStore.getState().requestDevelopNoteSend({ sessionId: 4, text: 'b', ids: [] });
    expect(useAppStore.getState()).toMatchObject({ developNoteSend: { sessionId: 4 }, developNoteSendFailed: { 3: 'no_chat' } });
    // The same worktree's again just replaces it.
    useAppStore.getState().requestDevelopNoteSend({ sessionId: 4, text: 'c', ids: [] });
    expect(useAppStore.getState().developNoteSendFailed).toEqual({ 3: 'no_chat' });
  });

  it('knows an open chat by its registration, which ends with the chat', () => {
    const off = useAppStore.getState().registerDevelopNoteReceiver(3);
    const off2 = useAppStore.getState().registerDevelopNoteReceiver(3);
    off();
    expect(useAppStore.getState().developNoteReceivers).toEqual({ 3: 1 });
    off2();
    expect(useAppStore.getState().developNoteReceivers).toEqual({});
  });

  it('does not clear another worktree\'s failure, nor take its place', () => {
    receiver();
    useAppStore.setState({ developNoteSendFailed: { 9: 'no_chat' } });
    add('one');
    sendDevelopNotes(3);
    expect(useAppStore.getState().developNoteSendFailed).toEqual({ 9: 'no_chat' });
    useAppStore.getState().finishDevelopNoteSend(useAppStore.getState().developNoteSend!.nonce, 'disconnected');
    expect(useAppStore.getState().developNoteSendFailed).toEqual({ 9: 'no_chat', 3: 'disconnected' });
    useAppStore.getState().dismissDevelopNoteSendFailed(3);
    expect(useAppStore.getState().developNoteSendFailed).toEqual({ 9: 'no_chat' });
  });

  it('counts a chat that does not answer in time as having no chat, and leaves the notes', () => {
    receiver();
    add('one');
    sendDevelopNotes(3);
    vi.advanceTimersByTime(NOTE_SEND_TIMEOUT_MS);
    expect(useAppStore.getState()).toMatchObject({ developNoteSend: null, developNoteSendFailed: { 3: 'no_chat' } });
    expect(getNotes(3)).toHaveLength(1);
  });

  it('does not fail a later request when an earlier one times out', () => {
    receiver();
    add('one');
    sendDevelopNotes(3);
    vi.advanceTimersByTime(NOTE_SEND_TIMEOUT_MS - 100);
    sendDevelopNotes(3);
    vi.advanceTimersByTime(200);
    expect(useAppStore.getState().developNoteSend).not.toBeNull();
    expect(useAppStore.getState().developNoteSendFailed).toEqual({});
  });
});

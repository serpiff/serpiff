import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import {
  decideInput,
  decideReconnect,
  disconnectMessage,
  encodeBinaryInput,
  encodeInput,
  exitedLine,
  isReplayedControl,
  isRestartKey,
  isTerminalToggleShortcut,
  parseTerminalControl,
  RECONNECT_DELAYS_MS,
  resizeMessage,
  shouldSendResize,
  STABLE_OPEN_MS,
  shouldRecheckLayout,
  terminalShortcut,
  terminalUrl,
} from './terminalConnection';

describe('decideReconnect', () => {
  it('never reconnects by itself after being replaced (4001)', () => {
    expect(decideReconnect(4001, 'replaced by another connection', 0, 5000)).toEqual({
      action: 'stop',
      disconnect: { kind: 'replaced' },
    });
  });

  it('stops after a rejection (1011) and keeps the reason, so a click can retry', () => {
    expect(decideReconnect(1011, 'failed to start the shell: nope', 0, null)).toEqual({
      action: 'stop',
      disconnect: { kind: 'failed', reason: 'failed to start the shell: nope' },
    });
  });

  it.each([1001, 1006, 1000, 1005])('retries close code %i with a growing delay', (code) => {
    let attempt = 0;
    const delays: number[] = [];
    for (;;) {
      const d = decideReconnect(code, '', attempt, null);
      if (d.action === 'stop') {
        expect(d.disconnect).toEqual({ kind: 'lost' });
        break;
      }
      delays.push(d.delayMs);
      attempt = d.attempt;
    }
    expect(delays).toEqual([...RECONNECT_DELAYS_MS]);
    expect(delays).toEqual([...delays].sort((a, b) => a - b));
  });

  it('starts over after a connection that stayed open', () => {
    const last = RECONNECT_DELAYS_MS.length;
    expect(decideReconnect(1006, '', last, STABLE_OPEN_MS - 1).action).toBe('stop');
    expect(decideReconnect(1006, '', last, STABLE_OPEN_MS)).toEqual({
      action: 'retry',
      delayMs: RECONNECT_DELAYS_MS[0],
      attempt: 1,
    });
  });
});

describe('disconnectMessage', () => {
  it('says what a click does', () => {
    expect(disconnectMessage({ kind: 'replaced' }, translator('en'))).toBe('Opened elsewhere — click to reconnect');
    expect(disconnectMessage({ kind: 'lost' }, translator('en'))).toBe('Disconnected — click to reconnect');
    expect(disconnectMessage({ kind: 'failed', reason: 'boom' }, translator('en'))).toBe('boom — click to reconnect');
    expect(disconnectMessage({ kind: 'failed', reason: '' }, translator('en'))).toBe(
      'The terminal could not be started — click to reconnect',
    );
  });
});

describe('terminalUrl', () => {
  it('follows the page scheme and host', () => {
    expect(terminalUrl(7, 's1', 'abc', { protocol: 'http:', host: '127.0.0.1:3939' })).toBe(
      'ws://127.0.0.1:3939/api/sessions/7/terminal?shell=s1&token=abc',
    );
    expect(terminalUrl(7, 's1', 'a b', { protocol: 'https:', host: 'localhost:5173' })).toBe(
      'wss://localhost:5173/api/sessions/7/terminal?shell=s1&token=a%20b',
    );
  });
});

describe('parseTerminalControl', () => {
  it('reads exited, with or without a code', () => {
    expect(parseTerminalControl('{"type":"exited","code":2}')).toEqual({ type: 'exited', code: 2 });
    expect(parseTerminalControl('{"type":"exited","code":null}')).toEqual({ type: 'exited', code: null });
  });

  it('ignores anything else', () => {
    expect(parseTerminalControl('nope')).toBeNull();
    expect(parseTerminalControl('{"type":"other"}')).toBeNull();
    expect(parseTerminalControl('3')).toBeNull();
    expect(parseTerminalControl('null')).toBeNull();
  });
});

describe('exit and restart', () => {
  it('words the exit line', () => {
    expect(exitedLine(0, translator('en'))).toBe('[Process exited with code 0] — press Enter to restart');
    expect(exitedLine(null, translator('en'))).toBe('[Process exited] — press Enter to restart');
  });

  it('restarts on Enter only', () => {
    expect(isRestartKey('\r')).toBe(true);
    for (const other of ['\n', 'a', ' ', '\x1b', '\r\r', 'ls\r', '']) expect(isRestartKey(other)).toBe(false);
  });
});

describe('decideInput', () => {
  it('sends while the shell runs', () => {
    expect(decideInput({ replaying: false, exited: false }, 'ls\r')).toBe('send');
  });

  it('drops everything during the replay, Enter included, even if exited', () => {
    expect(decideInput({ replaying: true, exited: false }, '\x1b[?1;2c')).toBe('drop');
    expect(decideInput({ replaying: true, exited: true }, '\r')).toBe('drop');
  });

  it('restarts on Enter after the exit and drops the rest', () => {
    expect(decideInput({ replaying: false, exited: true }, '\r')).toBe('restart');
    expect(decideInput({ replaying: false, exited: true }, 'a')).toBe('drop');
  });
});

describe('isReplayedControl', () => {
  it('matches the replayed marker only', () => {
    expect(isReplayedControl('{"type":"replayed"}')).toBe(true);
    expect(isReplayedControl('{"type":"exited","code":0}')).toBe(false);
    expect(isReplayedControl('replayed')).toBe(false);
    expect(isReplayedControl('null')).toBe(false);
  });
});

describe('shouldSendResize', () => {
  it('sends the first size and every change, not a repeat or a zero', () => {
    expect(shouldSendResize(null, 80, 24)).toBe(true);
    expect(shouldSendResize({ cols: 80, rows: 24 }, 80, 24)).toBe(false);
    expect(shouldSendResize({ cols: 80, rows: 24 }, 81, 24)).toBe(true);
    expect(shouldSendResize({ cols: 80, rows: 24 }, 80, 25)).toBe(true);
    expect(shouldSendResize(null, 0, 24)).toBe(false);
    expect(shouldSendResize(null, 80, Number.NaN)).toBe(false);
  });

  it('builds the control JSON', () => {
    expect(JSON.parse(resizeMessage(100, 30))).toEqual({ type: 'resize', cols: 100, rows: 30 });
  });
});

describe('input encoding', () => {
  it('sends onData as UTF-8', () => {
    expect([...encodeInput('aあ')]).toEqual([0x61, 0xe3, 0x81, 0x82]);
  });

  it('sends onBinary byte for byte', () => {
    expect([...encodeBinaryInput('\x1b[M\xff\x80')]).toEqual([0x1b, 0x5b, 0x4d, 0xff, 0x80]);
  });
});

describe('terminalUrl and the open flag (docs/design.md §42)', () => {
  const loc = { protocol: 'http:', host: 'localhost:3939' };
  it('is plain for a first connect or an automatic reconnect', () => {
    expect(terminalUrl(7, 's1', 'tok', loc)).toBe('ws://localhost:3939/api/sessions/7/terminal?shell=s1&token=tok');
  });
  it('adds open=1 for the reader\'s click', () => {
    expect(terminalUrl(7, 's1', 'tok', loc, true)).toBe('ws://localhost:3939/api/sessions/7/terminal?shell=s1&token=tok&open=1');
  });
});

describe('the preparing frame', () => {
  it('is read as a control message', () => {
    expect(parseTerminalControl('{"type":"preparing"}')).toEqual({ type: 'preparing' });
  });
  it('the 1011 reasons of §42 stop the retries and wait for a click', () => {
    for (const reason of ['The session has no worktree', 'The worktree was given to another session', 'Preparing the worktree took too long']) {
      expect(decideReconnect(1011, reason, 0, null)).toEqual({ action: 'stop', disconnect: { kind: 'failed', reason } });
      expect(disconnectMessage({ kind: 'failed', reason }, translator('en'))).toBe(`${reason} — click to reconnect`);
    }
  });
});

describe('isTerminalToggleShortcut', () => {
  const base = { ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, code: 'Backquote', key: '`' };
  it('is Ctrl+` only', () => {
    expect(isTerminalToggleShortcut(base)).toBe(true);
    expect(isTerminalToggleShortcut({ ...base, ctrlKey: false })).toBe(false);
    expect(isTerminalToggleShortcut({ ...base, metaKey: true })).toBe(false);
    expect(isTerminalToggleShortcut({ ...base, altKey: true })).toBe(false);
    expect(isTerminalToggleShortcut({ ...base, code: 'KeyA', key: 'a' })).toBe(false);
  });

  it('accepts the physical key even when it types something else (Ctrl reports a control char)', () => {
    expect(isTerminalToggleShortcut({ ...base, key: 'Dead' })).toBe(true);
    expect(isTerminalToggleShortcut({ ...base, key: '\u0000' })).toBe(true);
  });

  it('rejects Ctrl+Shift+` on a US layout (that is ~)', () => {
    expect(isTerminalToggleShortcut({ ...base, shiftKey: true, key: '~' })).toBe(false);
  });

  it('accepts a JIS keyboard, where ` is Shift+@', () => {
    expect(isTerminalToggleShortcut({ ...base, shiftKey: true, code: 'BracketLeft', key: '`' })).toBe(true);
  });
});

describe('shouldRecheckLayout', () => {
  it('looks at the layout after every close but a takeover', () => {
    for (const code of [1001, 1006, 1011, 1000]) expect(shouldRecheckLayout(code)).toBe(true);
    expect(shouldRecheckLayout(4001)).toBe(false);
  });
});

describe('terminalShortcut', () => {
  const key = (o: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>> & { code?: string; key: string }) => ({
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    code: '',
    ...o,
  });

  it('Ctrl+Shift+` (US: ~ on Backquote) opens a new tab', () => {
    expect(terminalShortcut(key({ ctrlKey: true, shiftKey: true, code: 'Backquote', key: '~' }))).toBe('new-tab');
    expect(terminalShortcut(key({ ctrlKey: true, shiftKey: true, code: 'Backquote', key: 'Dead' }))).toBe('new-tab');
  });

  it('on a JIS keyboard it is Ctrl+Shift+^ (~), not the toggle\'s Ctrl+Shift+@', () => {
    expect(terminalShortcut(key({ ctrlKey: true, shiftKey: true, code: 'Equal', key: '~' }))).toBe('new-tab');
    expect(terminalShortcut(key({ ctrlKey: true, shiftKey: true, code: 'BracketLeft', key: '`' }))).toBeNull();
  });

  it('does not take the plain toggle', () => {
    expect(terminalShortcut(key({ ctrlKey: true, code: 'Backquote', key: '`' }))).toBeNull();
  });

  it('⌘\\ splits (JIS: ¥)', () => {
    expect(terminalShortcut(key({ metaKey: true, code: 'Backslash', key: '\\' }))).toBe('split');
    expect(terminalShortcut(key({ metaKey: true, code: 'IntlYen', key: '¥' }))).toBe('split');
    expect(terminalShortcut(key({ metaKey: true, shiftKey: true, key: '\\' }))).toBeNull();
    expect(terminalShortcut(key({ code: 'Backslash', key: '\\' }))).toBeNull();
  });

  it('⌘⌥← / ⌘⌥→ move the focus', () => {
    expect(terminalShortcut(key({ metaKey: true, altKey: true, key: 'ArrowLeft' }))).toBe('focus-prev');
    expect(terminalShortcut(key({ metaKey: true, altKey: true, key: 'ArrowRight' }))).toBe('focus-next');
    expect(terminalShortcut(key({ altKey: true, key: 'ArrowLeft' }))).toBeNull();
    expect(terminalShortcut(key({ metaKey: true, key: 'ArrowLeft' }))).toBeNull();
  });

  it('⌘⇧[ / ⌘⇧] switch tabs, by character (Shift makes them { })', () => {
    expect(terminalShortcut(key({ metaKey: true, shiftKey: true, code: 'BracketLeft', key: '{' }))).toBe('tab-prev');
    expect(terminalShortcut(key({ metaKey: true, shiftKey: true, code: 'BracketRight', key: '}' }))).toBe('tab-next');
    // JIS: [ is on BracketRight
    expect(terminalShortcut(key({ metaKey: true, shiftKey: true, code: 'BracketRight', key: '{' }))).toBe('tab-prev');
    expect(terminalShortcut(key({ metaKey: true, key: '[' }))).toBeNull();
    expect(terminalShortcut(key({ key: '[' }))).toBeNull();
  });
});

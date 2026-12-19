// @vitest-environment happy-dom
// Unsent chat text kept per frame (docs/design.md §66).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatAttachment } from './chatAttachments';
import {
  botDraftKey,
  CHAT_DRAFTS_KEY,
  clearDraft,
  mergeDrafts,
  MAX_STORED_BYTES,
  MAX_STORED_DRAFTS,
  PERSIST_DELAY_MS,
  readDraft,
  resetDrafts,
  writeDraft,
} from './chatDrafts';

const file = (name = 'a.txt'): ChatAttachment => ({ name, kind: 'text', size: 1, thumbnail: null, media_type: 'text/plain', data: 'YQ==' });
const stored = () => JSON.parse(localStorage.getItem(CHAT_DRAFTS_KEY) ?? 'null') as Record<string, { t: string; at: number }> | null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  localStorage.clear();
  resetDrafts();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('chatDrafts', () => {
  it('reads what was written, with the attachments', () => {
    const a = [file()];
    writeDraft('1:', 'hello', a);
    expect(readDraft('1:')).toMatchObject({ text: 'hello', attachments: a });
    expect(readDraft('2:')).toBeUndefined();
  });

  it('removes a draft whose text and attachments are both empty, and keeps one with either', () => {
    writeDraft('1:', 'x', []);
    writeDraft('1:', '', []);
    expect(readDraft('1:')).toBeUndefined();
    writeDraft('1:', '', [file()]);
    expect(readDraft('1:')).toMatchObject({ text: '', attachments: [expect.anything()] });
    writeDraft('2:', '  ', []);
    expect(readDraft('2:')?.text).toBe('  ');
  });

  it('clears', () => {
    writeDraft('1:', 'x', []);
    clearDraft('1:');
    expect(readDraft('1:')).toBeUndefined();
    vi.advanceTimersByTime(PERSIST_DELAY_MS);
    expect(stored()).toBeNull();
  });

  it('writes localStorage after the debounce, texts only', () => {
    writeDraft('1:', 'a', [file()]);
    vi.advanceTimersByTime(PERSIST_DELAY_MS - 1);
    expect(localStorage.getItem(CHAT_DRAFTS_KEY)).toBeNull();
    writeDraft('1:', 'ab', []);
    vi.advanceTimersByTime(PERSIST_DELAY_MS - 1);
    expect(localStorage.getItem(CHAT_DRAFTS_KEY)).toBeNull();
    vi.advanceTimersByTime(1);
    expect(stored()).toEqual({ '1:': { t: 'ab', at: 1_000_000 + PERSIST_DELAY_MS - 1 } });
    expect(localStorage.getItem(CHAT_DRAFTS_KEY)).not.toContain('YQ==');
  });

  it('does not store a draft with attachments only', () => {
    writeDraft('1:', '', [file()]);
    vi.advanceTimersByTime(PERSIST_DELAY_MS);
    expect(stored()).toBeNull();
  });

  it('writes at once on pagehide', () => {
    writeDraft('1:', 'a', []);
    window.dispatchEvent(new Event('pagehide'));
    expect(stored()).toEqual({ '1:': { t: 'a', at: 1_000_000 } });
  });

  it('comes back from localStorage after a restart', () => {
    writeDraft('1:', 'a', []);
    window.dispatchEvent(new Event('pagehide'));
    resetDrafts();
    expect(readDraft('1:')).toMatchObject({ text: 'a', attachments: [] });
  });

  it('does not move `at` when the same value is written again', () => {
    const a = [file()];
    writeDraft('1:', 'a', a);
    vi.setSystemTime(2_000_000);
    writeDraft('1:', 'a', a);
    window.dispatchEvent(new Event('pagehide'));
    expect(stored()?.['1:']?.at).toBe(1_000_000);
    vi.setSystemTime(3_000_000);
    writeDraft('1:', 'b', a);
    window.dispatchEvent(new Event('pagehide'));
    expect(stored()?.['1:']?.at).toBe(3_000_000);
  });

  it('keeps 50 in localStorage, dropping the oldest, and all in memory', () => {
    for (let i = 0; i < MAX_STORED_DRAFTS + 3; i++) {
      vi.setSystemTime(1_000_000 + i);
      writeDraft(`${i}:`, `t${i}`, []);
    }
    window.dispatchEvent(new Event('pagehide'));
    const s = stored()!;
    expect(Object.keys(s)).toHaveLength(MAX_STORED_DRAFTS);
    expect(s['0:']).toBeUndefined();
    expect(s['2:']).toBeUndefined();
    expect(s['3:']).toBeDefined();
    expect(readDraft('0:')?.text).toBe('t0');
  });

  const bytesOf = (s: string) => new TextEncoder().encode(s).length;

  it('keeps the newest that fit and leaves out everything older once the total is over', () => {
    const put = (key: string, n: number, at: number) => {
      vi.setSystemTime(at);
      writeDraft(key, 'x'.repeat(n), []);
    };
    put('old-small:', 10, 1_000_001);
    put('mid:', 100 * 1024, 1_000_002);
    put('new:', 200 * 1024, 1_000_003);
    window.dispatchEvent(new Event('pagehide'));
    expect(Object.keys(stored()!)).toEqual(['new:']);
    expect(bytesOf(localStorage.getItem(CHAT_DRAFTS_KEY)!)).toBeLessThanOrEqual(MAX_STORED_BYTES);
    expect(readDraft('old-small:')?.text).toHaveLength(10);
  });

  it('keeps a small older one when the newest is over the size alone', () => {
    writeDraft('small:', 's', []);
    vi.setSystemTime(2_000_000);
    writeDraft('huge:', 'x'.repeat(MAX_STORED_BYTES), []);
    window.dispatchEvent(new Event('pagehide'));
    expect(Object.keys(stored()!)).toEqual(['small:']);
    expect(readDraft('huge:')?.text).toHaveLength(MAX_STORED_BYTES);
  });

  it('keeps two entries whose JSON is exactly the limit, and what is stored is within it in real bytes', () => {
    // `{"a:":{"t":"...","at":N},"b:":{"t":"...","at":N}}` with the two texts filling it to the byte.
    const at = 1_000_000;
    const overhead = bytesOf(JSON.stringify({ 'a:': { t: '', at }, 'b:': { t: '', at: at + 1 } }));
    const first = Math.floor((MAX_STORED_BYTES - overhead) / 2);
    const second = MAX_STORED_BYTES - overhead - first;
    vi.setSystemTime(at);
    writeDraft('a:', 'x'.repeat(first), []);
    vi.setSystemTime(at + 1);
    writeDraft('b:', 'x'.repeat(second), []);
    window.dispatchEvent(new Event('pagehide'));
    expect(Object.keys(stored()!).sort()).toEqual(['a:', 'b:']);
    expect(bytesOf(localStorage.getItem(CHAT_DRAFTS_KEY)!)).toBe(MAX_STORED_BYTES);
  });

  it('measures in UTF-8 bytes', () => {
    const jp = 'あ'.repeat(60 * 1024);
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(1_000_000 + i);
      writeDraft(`${i}:`, jp, []);
    }
    window.dispatchEvent(new Event('pagehide'));
    expect(Object.keys(stored()!)).toEqual(['2:']);
    expect(bytesOf(localStorage.getItem(CHAT_DRAFTS_KEY)!)).toBeLessThanOrEqual(MAX_STORED_BYTES);
  });

  it('drops broken JSON and values of the wrong shape', () => {
    localStorage.setItem(CHAT_DRAFTS_KEY, '{nope');
    resetDrafts();
    expect(readDraft('1:')).toBeUndefined();
    localStorage.setItem(CHAT_DRAFTS_KEY, '[1,2]');
    resetDrafts();
    expect(readDraft('0')).toBeUndefined();
    localStorage.setItem(
      CHAT_DRAFTS_KEY,
      JSON.stringify({ ok: { t: 'fine', at: 5 }, a: 'str', b: { t: 1, at: 2 }, c: { t: 'x' }, d: null, e: { t: '', at: 1 } }),
    );
    resetDrafts();
    expect(readDraft('ok')).toMatchObject({ text: 'fine', attachments: [] });
    for (const k of ['a', 'b', 'c', 'd', 'e']) expect(readDraft(k)).toBeUndefined();
  });

  it('works in memory when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    resetDrafts();
    writeDraft('1:', 'a', []);
    expect(() => vi.advanceTimersByTime(PERSIST_DELAY_MS)).not.toThrow();
    expect(() => window.dispatchEvent(new Event('pagehide'))).not.toThrow();
    expect(readDraft('1:')?.text).toBe('a');
  });

  it('merges two drafts, the older first, leaving a blank text out', () => {
    const f1 = file('1.txt');
    const f2 = file('2.txt');
    expect(mergeDrafts({ text: 'new', attachments: [f2], at: 2 }, { text: 'old', attachments: [f1], at: 1 })).toEqual({
      text: 'old\n\nnew',
      attachments: [f1, f2],
      at: 2,
    });
    expect(mergeDrafts({ text: ' ', attachments: [], at: 1 }, { text: 'x', attachments: [], at: 2 })?.text).toBe('x');
    expect(mergeDrafts({ text: 'x', attachments: [], at: 1 }, undefined)?.text).toBe('x');
    expect(mergeDrafts(undefined, undefined)).toBeUndefined();
  });
});

describe('a bot\'s draft key (docs/design.md §76)', () => {
  it('cannot be a session\'s `<session>:<chat>`, whatever the numbers are', () => {
    expect(botDraftKey(3)).toBe('bot:3');
    writeDraft('3:', 'a session\'s', []);
    writeDraft(botDraftKey(3), 'a bot\'s', []);
    expect(readDraft('3:')!.text).toBe('a session\'s');
    expect(readDraft(botDraftKey(3))!.text).toBe('a bot\'s');
    expect(/^\d+:\d*$/.test(botDraftKey(3))).toBe(false);
  });
});

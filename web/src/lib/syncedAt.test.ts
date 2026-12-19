import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import { newerPolledAt, syncedLabel } from './syncedAt';

describe('newerPolledAt', () => {
  it('keeps the later time, null being the oldest', () => {
    expect(newerPolledAt(null, null)).toBeNull();
    expect(newerPolledAt(null, '2026-10-13T00:00:10Z')).toBe('2026-10-13T00:00:10Z');
    expect(newerPolledAt('2026-10-13T00:00:10Z', null)).toBe('2026-10-13T00:00:10Z');
    expect(newerPolledAt('2026-10-13T00:00:10Z', '2026-10-13T00:00:05Z')).toBe('2026-10-13T00:00:10Z');
    expect(newerPolledAt('2026-10-13T00:00:05Z', '2026-10-13T00:00:10Z')).toBe('2026-10-13T00:00:10Z');
  });
  it('compares instants, not strings', () => {
    expect(newerPolledAt('2026-10-13T09:00:00+09:00', '2026-10-13T00:30:00Z')).toBe('2026-10-13T00:30:00Z');
  });
  it('lets a parseable time beat garbage', () => {
    expect(newerPolledAt('nope', '2026-10-13T00:00:10Z')).toBe('2026-10-13T00:00:10Z');
    expect(newerPolledAt('2026-10-13T00:00:10Z', 'nope')).toBe('2026-10-13T00:00:10Z');
  });
});

describe('syncedLabel', () => {
  const now = new Date('2026-10-13T00:10:00Z');
  const en = translator('en');
  it('says Auto-update off whatever polled_at is', () => {
    expect(syncedLabel({ auto_update: false, polled_at: '2026-10-13T00:08:00Z' }, now, en, 'en')).toMatchObject({ text: 'Auto-update off', faint: true });
  });
  it('says Not synced yet for null', () => {
    expect(syncedLabel({ auto_update: true, polled_at: null }, now, en, 'en')).toMatchObject({ text: 'Not synced yet', title: null, faint: false });
  });
  it('says Synced with a relative time and an absolute title', () => {
    const l = syncedLabel({ auto_update: true, polled_at: '2026-10-13T00:08:00Z' }, now, en, 'en');
    expect(l.text).toBe('Synced 2m ago');
    expect(l.title).not.toBeNull();
  });
  it('words the relative time and formats the title in the given language', () => {
    const polled_at = '2026-10-13T00:08:00Z';
    const l = syncedLabel({ auto_update: true, polled_at }, now, translator('ja'), 'ja');
    expect(l.text).toBe('最終同期：2分前');
    expect(l.title).toBe(new Date(polled_at).toLocaleString('ja'));
  });
});

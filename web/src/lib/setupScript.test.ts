import { describe, expect, it } from 'vitest';

import type { SetupScriptRun } from '../api/types';
import { translator } from '../i18n';
import { hasSetupScriptRow, setupRunRefusedKey, setupStatusLabel } from './setupScript';

const en = translator('en');

const run = (over: Partial<SetupScriptRun>): SetupScriptRun => ({
  status: 'failed',
  exit_code: null,
  reason: null,
  finished_at: null,
  ...over,
});

describe('setupStatusLabel (docs/design.md §39)', () => {
  it('names each state', () => {
    expect(setupStatusLabel(null, en)).toEqual({ text: 'Not run yet', tone: 'muted' });
    expect(setupStatusLabel(run({ status: 'running' }), en)).toEqual({ text: 'Running…', tone: 'running' });
    expect(setupStatusLabel(run({ status: 'succeeded', exit_code: 0 }), en)).toEqual({ text: 'Succeeded', tone: 'ok' });
    expect(setupStatusLabel(run({ status: 'canceled' }), en)).toEqual({ text: 'Canceled', tone: 'muted' });
  });

  it('shows the exit code of a failed run, or the reason without one', () => {
    expect(setupStatusLabel(run({ exit_code: 127 }), en)).toEqual({ text: 'Failed (exit 127)', tone: 'danger' });
    expect(setupStatusLabel(run({ reason: 'timeout' }), en).text).toBe('Timed out');
    expect(setupStatusLabel(run({ reason: 'interrupted' }), en).text).toBe('Interrupted');
    expect(setupStatusLabel(run({ reason: 'spawn' }), en).text).toBe('Could not start');
    expect(setupStatusLabel(run({ reason: 'signal' }), en).text).toBe('Killed by a signal');
    expect(setupStatusLabel(run({}), en).text).toBe('Failed');
  });
});

describe('hasSetupScriptRow', () => {
  it('is true for a managed worktree (script set or not) and false for an external one', () => {
    expect(hasSetupScriptRow({ worktree_mode: 'managed' })).toBe(true);
    expect(hasSetupScriptRow({ worktree_mode: 'external' })).toBe(false);
  });
});

describe('setupRunRefusedKey (docs/design.md §42)', () => {
  it('words the two 409 codes and leaves other errors alone', () => {
    const key = setupRunRefusedKey('worktree_preparing');
    expect(key).not.toBeNull();
    expect(en(key!)).toBe('The worktree is still being prepared. Run it again in a moment.');
    const unassigned = setupRunRefusedKey('worktree_unassigned');
    expect(en(unassigned!)).toBe('This session has no worktree right now. Use Prepare worktree in the ⚠ list first.');
    expect(setupRunRefusedKey('other')).toBeNull();
    expect(setupRunRefusedKey(undefined)).toBeNull();
  });
});

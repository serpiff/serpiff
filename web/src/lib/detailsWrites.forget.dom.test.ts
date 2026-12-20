// @vitest-environment happy-dom
//
// A session or repository deleted while a Details dialog's write is on its way (Issue #1247, docs/design.md §54):
// the answer is dropped, so a failure after the deletion shows neither a line nor a toast. Goes through the real
// delete paths (`onSessionDeleted`, `onRepoDeleted`), which forget the session's writes.

import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import { onRepoDeleted, onSessionDeleted } from '../api/queries';
import { useAppStore } from '../store';
import { resetDetailsWrites, submitInBackground, useDetailsWrites } from './detailsWrites';

function start() {
  let reject!: (e: unknown) => void;
  submitInBackground({
    session: 7,
    section: 'assignees',
    change: { kind: 'assignees', add: [{ login: 'mika', name: null, avatar_url: null, bot: false }] },
    send: () => new Promise((_, rej) => (reject = rej)),
    idle: async () => undefined,
  });
  return reject;
}
const later = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  resetDetailsWrites();
  useAppStore.setState({ toasts: [] });
});

describe('forgetting a session that has a write on its way', () => {
  it.each([
    ['onSessionDeleted', (qc: QueryClient) => onSessionDeleted(qc, 7)],
    ['onRepoDeleted', (qc: QueryClient) => onRepoDeleted(qc, { repoId: 1, label: 'noi/serpiff', sessionIds: [7] })],
  ])('%s: the later failure raises no toast and leaves no line', async (_name, forget) => {
    const qc = new QueryClient();
    const reject = start();
    expect(useDetailsWrites.getState().pending[7]).toHaveLength(1);
    await forget(qc);
    expect(useDetailsWrites.getState().pending[7]).toBeUndefined();
    reject(new ApiError(502, 'GitHub request failed'));
    await later();
    await later();
    expect(useAppStore.getState().toasts).toEqual([]);
    expect(useDetailsWrites.getState().failures['7:assignees']).toBeUndefined();
    expect(useDetailsWrites.getState().pending[7]).toBeUndefined();
  });
});

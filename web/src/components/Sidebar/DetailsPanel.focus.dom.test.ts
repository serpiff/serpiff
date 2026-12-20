// @vitest-environment happy-dom
//
// The Details panel with its real dialogs (Issue #1055, docs/design.md §48 「フォーカスの戻し方」): closing a
// dialog opened from a section's `+` gives the focus back to that `+`, whether the click focused the button
// (a key, Chrome) or not (WebKit: the button the click landed on is remembered).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import type { DetailsInfo, ReviewersInfo } from '../../api/types';
import { DetailsPanel } from './DetailsPanel';
import { DETAILS_QUIET } from '../../testing/detailsQuiet';

vi.mock('./EmptyMark', () => ({ EmptyMark: () => null }));
const getDetailsCandidates = vi.fn<() => Promise<{ items: unknown[] }>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  getDetailsCandidates: () => getDetailsCandidates(),
  getReviewerCandidates: () => Promise.resolve({ items: [] }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REVIEWERS: ReviewersInfo = { reviewers: [], viewer_can_request: true, author_login: 'author', poll_interval_secs: 0 };
const DETAILS: DetailsInfo = { assignees: [], labels: [], milestone: null, ...DETAILS_QUIET, viewer_can_edit: true, viewer_can_create_labels: true, viewer_login: 'noi', poll_interval_secs: 0 };

let container: HTMLDivElement;
let root: Root;

async function settle() {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}
const plus = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

beforeEach(async () => {
  getDetailsCandidates.mockReset().mockResolvedValue({ items: [] });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.details(7), DETAILS);
  qc.setQueryData(keys.reviewers(7), REVIEWERS);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(DetailsPanel, { sessionId: 7, shown: true })));
  });
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('DetailsPanel — focus after a dialog closes', () => {
  it.each(['Add assignees', 'Add labels', 'Set milestone', 'Request reviewers'])('returns to the + of %s (focused by the click)', async (label) => {
    const button = plus(label);
    act(() => button.focus());
    await act(async () => button.click());
    await settle();
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.activeElement).not.toBe(button);
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await settle();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('returns to the + when the click did not focus it (WebKit)', async () => {
    const button = plus('Add labels');
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => button.click());
    await settle();
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    await settle();
    expect(document.activeElement).toBe(button);
  });
});

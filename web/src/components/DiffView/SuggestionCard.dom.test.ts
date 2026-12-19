// @vitest-environment happy-dom
//
// `SuggestionCard` (Issue #347, docs/design.md §24 "画面"): Accept / Edit only
// for a PR session (a `local_branch` has just Deny), Accept posts and
// invalidates threads + suggestions, Edit starts from `body` and posts the
// edited text (disabled while blank), Deny keeps the row, and a failure shows
// on one line under the card. Same raw `createRoot` setup as
// `Markdown.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { Suggestion } from '../../api/types';
import { clearRegisteredWork, hasRegisteredWork } from '../../lib/unsentWork';
import { SuggestionCard } from './SuggestionCard';

const acceptSuggestion = vi.fn<(id: number, suggestionId: number, body?: string) => Promise<unknown>>();
const putSuggestionState = vi.fn<(id: number, suggestionId: number, state: string) => Promise<unknown>>();
// The card reads the settings (the AI heading hint); no real request.
const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  acceptSuggestion: (id: number, suggestionId: number, body?: string) => acceptSuggestion(id, suggestionId, body),
  putSuggestionState: (id: number, suggestionId: number, state: string) => putSuggestionState(id, suggestionId, state),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SUGGESTION: Suggestion = {
  id: 5,
  run_id: 1,
  path: 'a.go',
  side: 'right',
  line: 12,
  start_line: null,
  body: 'Consider **nil** here',
  body_html: '<p>Consider <strong>nil</strong> here <span class="suggestion-link">x (http://e.com)</span></p>',
  contains_link: true,
  state: 'open',
  head_sha: 'h'.repeat(40),
  merge_base_sha: 'm'.repeat(40),
  decided_at: null,
  accepted_comment_id: null,
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeEach(() => {
  apiGet.mockReset().mockResolvedValue({ auto_view_generated: false, suggestion_ai_heading: false, ui_language: 'en', language: 'en' });
  acceptSuggestion.mockReset().mockResolvedValue({});
  putSuggestionState.mockReset().mockResolvedValue({ ...SUGGESTION, state: 'denied' });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  clearRegisteredWork();
  container.remove();
});

async function mount(canAccept: boolean) {
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: qc }, createElement(SuggestionCard, { sessionId: 7, suggestion: SUGGESTION, canAccept })),
    );
  });
}

function button(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => b.textContent === label);
}

async function click(el: HTMLElement | undefined) {
  await act(async () => {
    el?.click();
  });
}

describe('SuggestionCard', () => {
  it('shows the label, position, link chip and the server-rendered body', async () => {
    await mount(true);
    expect(container.textContent).toContain('✦ Claude');
    expect(container.textContent).toContain('L12'); // draftPositionLabel's label
    expect(container.textContent).toContain('Contains link');
    expect(container.querySelector('strong')?.textContent).toBe('nil');
    expect(container.querySelector('.suggestion-link')).not.toBeNull();
  });

  it('offers Accept, Edit and Deny in a PR session', async () => {
    await mount(true);
    expect(button('Accept')).toBeDefined();
    expect(button('Edit')).toBeDefined();
    expect(button('Deny')).toBeDefined();
  });

  it('offers neither Accept nor Edit in a local_branch session, only Deny', async () => {
    await mount(false);
    expect(button('Accept')).toBeUndefined();
    expect(button('Edit')).toBeUndefined();
    expect(button('Deny')).toBeDefined();
  });

  it('Accept posts the suggestion as written and drops threads and suggestions', async () => {
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    await mount(true);
    await click(button('Accept'));
    expect(acceptSuggestion).toHaveBeenCalledWith(7, 5, undefined);
    const keysDropped = invalidate.mock.calls.map(([f]) => JSON.stringify((f as { queryKey: unknown }).queryKey));
    expect(keysDropped).toContain(JSON.stringify(keys.threads(7)));
    expect(keysDropped).toContain(JSON.stringify(keys.suggestions(7)));
  });

  it('Edit starts from the body and Accept posts the edited text as typed (not trimmed)', async () => {
    await mount(true);
    await click(button('Edit'));
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea.value).toBe('Consider **nil** here');
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(textarea, '  Use a guard  ');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(button('Accept'));
    expect(acceptSuggestion).toHaveBeenCalledWith(7, 5, '  Use a guard  ');
  });

  it('holds unsent work (§107) only while an edit is changed and not empty; an untouched or cancelled one does not', async () => {
    await mount(true);
    expect(hasRegisteredWork()).toBe(false);
    await click(button('Edit'));
    expect(hasRegisteredWork()).toBe(false);
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    const type = async (v: string) =>
      act(async () => {
        setValue.call(textarea, v);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await type('changed');
    expect(hasRegisteredWork()).toBe(true);
    await type('   ');
    expect(hasRegisteredWork()).toBe(false);
    await type('changed again');
    await click(button('Cancel'));
    expect(hasRegisteredWork()).toBe(false);
    await click(button('Edit'));
    await type('again');
    act(() => root.unmount());
    expect(hasRegisteredWork()).toBe(false); // unmounting lets go
    root = createRoot(container);
  });

  it('says in Edit that an AI heading will be added, only while the setting is on', async () => {
    await mount(true);
    await click(button('Edit'));
    expect(container.textContent).not.toContain('An AI heading will be added when accepted.');
    await click(button('Cancel'));
    act(() => {
      qc.setQueryData(keys.settings(), { auto_view_generated: false, suggestion_ai_heading: true, ui_language: 'en', language: 'en' });
    });
    await click(button('Edit'));
    expect(container.textContent).toContain('An AI heading will be added when accepted.');
  });

  it('Edit\'s Accept is disabled while the text is only whitespace; Cancel returns to the card', async () => {
    await mount(true);
    await click(button('Edit'));
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(textarea, '   ');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(button('Accept')?.disabled).toBe(true);
    await click(button('Cancel'));
    expect(container.querySelector('textarea')).toBeNull();
    expect(button('Edit')).toBeDefined();
  });

  it('Deny sets the state to denied', async () => {
    await mount(false);
    await click(button('Deny'));
    expect(putSuggestionState).toHaveBeenCalledWith(7, 5, 'denied');
  });

  it('shows a failed Accept on one line under the card, by its code', async () => {
    acceptSuggestion.mockRejectedValue(new ApiError(409, 'x', undefined, undefined, undefined, undefined, 'github_head_mismatch'));
    await mount(true);
    await click(button('Accept'));
    expect(container.textContent).toContain("New commits on GitHub since this session's head — refresh and run again.");
  });

  it('shows nothing for an already_accepted failure (the list is just re-read)', async () => {
    acceptSuggestion.mockRejectedValue(new ApiError(409, 'x', undefined, undefined, undefined, undefined, 'already_accepted'));
    await mount(true);
    await click(button('Accept'));
    expect(container.textContent).not.toContain('Failed');
  });
});

// @vitest-environment happy-dom
//
// The PR picker's search state (Issue #432, docs/design.md §1 「PR の検索」): the three input
// states, the presets, the filter dropdowns that rewrite the string, the paging and the one-line
// failures. The dialog is mounted on its own; the form's wiring is in `NewSessionForm.dom.test.ts`.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { PullRequestPickerEntry, PullRequestSearchResponse } from '../../api/types';
import { useAppStore } from '../../store';
import { Dialog } from '../Dialog/Dialog';
import { PullRequestPickerDialog } from './PullRequestPickerDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const onClose = vi.fn();
const onSubmit = vi.fn();
const onOpenSession = vi.fn();

let container: HTMLDivElement;
let root: Root;
let client: QueryClient;

function pr(number: number, over: Partial<PullRequestPickerEntry> = {}): PullRequestPickerEntry {
  return {
    number,
    title: `Title ${number}`,
    draft: false,
    updated_at: '2026-10-01T00:00:00Z',
    author: { login: 'mika-dev', avatar_url: '' },
    session_id: null,
    state: 'open',
    labels: [],
    labels_total: 0,
    review_decision: null,
    ...over,
  };
}

const EMPTY_SECTIONS = { review_requested: [], review_requested_total: 0, yours: [], yours_total: 0, assigned: [], assigned_total: 0 };

/** The search answers, by decoded `q` (and `after`); anything else is an empty page. */
let searchAnswer: (q: string, after: string | null) => PullRequestSearchResponse | Error;
let searchPaths: string[];

beforeEach(() => {
  onClose.mockReset();
  onSubmit.mockReset();
  onOpenSession.mockReset();
  searchPaths = [];
  searchAnswer = () => ({ items: [], total: 0, end_cursor: null, ignored: [] });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/repos/1/pulls') return EMPTY_SECTIONS;
    if (path.startsWith('/api/repos/1/pulls/search?')) {
      searchPaths.push(path);
      const params = new URL(path, 'http://x').searchParams;
      const answer = searchAnswer(params.get('q') ?? '', params.get('after'));
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (path.startsWith('/api/repos/1/labels?')) {
      return { labels: [{ name: 'bug', color: 'd73a4a', description: null }, { name: 'good first issue', color: '7057ff', description: 'Easy' }] };
    }
    if (path.startsWith('/api/repos/1/users?')) {
      return { users: [{ login: 'gaearon', name: 'Dan', avatar_url: '' }] };
    }
    throw new Error(`unexpected GET ${path}`);
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount(initialQuery = '', selectAll = true, rowsAreChoices?: boolean) {
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(PullRequestPickerDialog, { repoId: 1, initialQuery, selectAll, onClose, onSubmit, onOpenSession, rowsAreChoices }),
      ),
    );
  });
  await sleep(5);
}

async function sleep(ms: number) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

const input = () => document.querySelector('[role="dialog"] form input') as HTMLInputElement;
const text = () => document.querySelector('[role="dialog"]')!.textContent ?? '';
const rows = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button[aria-label*="pull request #"]')];
const buttonByText = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent?.trim().startsWith(label));

async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function click(el: Element | undefined) {
  expect(el).toBeDefined();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function submit() {
  await act(async () => {
    input().closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await sleep(5);
}

const qOf = (path: string) => new URL(path, 'http://x').searchParams.get('q');

describe('the three input states', () => {
  it('shows the sections for an empty input, and searches nothing', async () => {
    await mount();
    await sleep(350);
    expect(searchPaths).toEqual([]);
    expect(text()).toContain('No open pull requests.');
  });

  it('a number only confirms with Enter and does not search', async () => {
    await mount('12', false);
    await sleep(350);
    await submit();
    expect(onSubmit).toHaveBeenCalledWith(12);
    expect(searchPaths).toEqual([]);
  });

  it('anything else searches 300ms after typing, and Enter does not confirm', async () => {
    searchAnswer = () => ({ items: [pr(5)], total: 1, end_cursor: null, ignored: [] });
    await mount();
    await type('is:open fix');
    await sleep(100);
    expect(searchPaths).toEqual([]);
    await sleep(300);
    expect(searchPaths.map(qOf)).toEqual(['is:open fix']);
    await sleep(10);
    expect(rows()).toHaveLength(1);
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('Enter searches at once', async () => {
    searchAnswer = () => ({ items: [pr(5)], total: 1, end_cursor: null, ignored: [] });
    await mount();
    await type('fix');
    await submit();
    expect(searchPaths.map(qOf)).toEqual(['fix']);
    expect(rows()).toHaveLength(1);
  });
});

describe('the presets', () => {
  it('replace the input and search at once', async () => {
    searchAnswer = () => ({ items: [pr(5)], total: 1, end_cursor: null, ignored: [] });
    await mount();
    await click(buttonByText('Yours'));
    await sleep(5);
    expect(input().value).toBe('is:open author:@me');
    expect(searchPaths.map(qOf)).toEqual(['is:open author:@me']);
    await click(buttonByText('Review requested'));
    await sleep(5);
    expect(input().value).toBe('is:open review-requested:@me');
    await click(buttonByText('Assigned'));
    await sleep(5);
    expect(input().value).toBe('is:open assignee:@me');
  });
});

describe('rows', () => {
  it('shows the labels (3 and +N), the state, Draft and the review decision, and picks closed and merged ones', async () => {
    const labels = ['a', 'b', 'c', 'd'].map((name) => ({ name, color: 'fbca04' }));
    searchAnswer = () => ({
      items: [
        pr(1, { labels, labels_total: 12, review_decision: 'changes_requested', draft: true }),
        pr(2, { state: 'merged' }),
        pr(3, { state: 'closed', session_id: 9 }),
      ],
      total: 3,
      end_cursor: null,
      ignored: [],
    });
    await mount('x', true);
    await sleep(350);
    const [first, second, third] = rows();
    expect(first!.querySelectorAll('[title="a"], [title="b"], [title="c"]')).toHaveLength(3);
    expect(first!.querySelector('[title="d"]')).toBeNull();
    expect(first!.textContent).toContain('+9');
    expect(first!.textContent).toContain('Draft');
    expect(first!.textContent).toContain('Changes requested');
    expect((first!.querySelector('[title="a"]') as HTMLElement).style.color).not.toBe('');
    expect(second!.querySelector('[role="img"]')!.getAttribute('title')).toBe('This pull request is merged');
    expect(third!.querySelector('[role="img"]')!.getAttribute('title')).toBe('This pull request is closed');
    await click(second);
    expect(onSubmit).toHaveBeenCalledWith(2);
    await click(third);
    expect(onOpenSession).toHaveBeenCalledWith(9);
  });
});

describe('rowsAreChoices', () => {
  it('picks a row that has a session instead of opening it', async () => {
    searchAnswer = () => ({ items: [pr(3, { session_id: 9 })], total: 1, end_cursor: null, ignored: [] });
    await mount('x', true, true);
    await sleep(350);
    expect(rows()[0]!.getAttribute('aria-label')).toMatch(/^Use pull request #3/);
    await click(rows()[0]);
    expect(onSubmit).toHaveBeenCalledWith(3);
    expect(onOpenSession).not.toHaveBeenCalled();
  });
});

describe('paging', () => {
  it('loads the next page with the cursor and says how many of the total', async () => {
    searchAnswer = (_q, after) =>
      after === null
        ? { items: [pr(10), pr(9)], total: 3, end_cursor: 'c1', ignored: [] }
        : { items: [pr(8)], total: 3, end_cursor: null, ignored: [] };
    await mount('x', true);
    await sleep(350);
    expect(rows()).toHaveLength(2);
    expect(buttonByText('Load more')!.textContent).toBe('Load more (2 of 3)');
    await click(buttonByText('Load more'));
    await sleep(5);
    expect(rows()).toHaveLength(3);
    expect(searchPaths.map((p) => new URL(p, 'http://x').searchParams.get('after'))).toEqual([null, 'c1']);
    expect(buttonByText('Load more')).toBeUndefined();
  });

  it('notes the cap when there are more than 1000', async () => {
    searchAnswer = () => ({ items: [pr(10)], total: 4321, end_cursor: 'c1', ignored: [] });
    await mount('x', true);
    await sleep(350);
    expect(text()).toContain('Showing only the first 1000.');
    expect(buttonByText('Load more')!.textContent).toBe('Load more (1 of 4321)');
  });

  it('says so when nothing matches', async () => {
    await mount('x', true);
    await sleep(350);
    expect(text()).toContain('No matches.');
  });
});

describe('warnings and failures', () => {
  it('warns about a key GitHub does not know, and about the server ignoring the scope', async () => {
    searchAnswer = () => ({ items: [pr(1)], total: 1, end_cursor: null, ignored: ['repo:other/x', 'is:issue'] });
    await mount('autor:noi repo:other/x is:issue is:bogus', true);
    await sleep(350);
    expect(text()).toContain('"autor:" is not a GitHub filter, so it is searched as text. (1 more)');
    expect(text()).toContain('repo:other/x, is:issue ignored');
  });

  it('shows one line for a failed search, and tells the rate limit apart', async () => {
    searchAnswer = () => new ApiError(502, 'GitHub unreachable');
    await mount('x', true);
    await sleep(350);
    expect(text()).toContain('Could not search pull requests.');
    expect(rows()).toHaveLength(0);
    // The input and the dropdowns stay usable.
    expect(buttonByText('Author')).toBeDefined();

    searchAnswer = () => new ApiError(502, 'API rate limit exceeded for user ID 1.');
    await type('y');
    await submit();
    expect(text()).toContain("Hit GitHub's rate limit.");
  });
});

describe('the filter dropdowns', () => {
  async function pick(button: string, option: string | RegExp) {
    await click(buttonByText(button));
    const options = [...document.querySelectorAll<HTMLElement>('[data-testid="filter-option"]')];
    await click(options.find((o) => (typeof option === 'string' ? o.textContent?.includes(option) : option.test(o.textContent ?? ''))));
    await sleep(5);
  }

  it('Author replaces the author tokens and keeps a negated one', async () => {
    await mount('-author:x author:a fix', true);
    await pick('Author', '@me');
    expect(input().value).toBe('-author:x fix author:@me');
    expect(searchPaths.map(qOf).at(-1)).toBe('-author:x fix author:@me');
  });

  it('Author takes the typed value as is, and the people GitHub offers', async () => {
    await mount('fix', true);
    await click(buttonByText('Author'));
    const search = document.querySelector<HTMLInputElement>('[role="dialog"] input[placeholder="Search people or enter a name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'app/github-actions');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await sleep(300);
    expect(apiGet).toHaveBeenCalledWith('/api/repos/1/users?role=mentionable&query=app%2Fgithub-actions');
    await sleep(10);
    const options = [...document.querySelectorAll<HTMLElement>('[data-testid="filter-option"]')].map((o) => o.textContent);
    expect(options).toEqual(['@me', 'Use "app/github-actions"', 'gaearonDan']);
    await click(document.querySelectorAll('[data-testid="filter-option"]')[1]);
    await sleep(5);
    expect(input().value).toBe('fix author:app/github-actions');
  });

  it('Assignee asks for the assignable people', async () => {
    await mount('fix', true);
    await click(buttonByText('Assignee'));
    const search = document.querySelector<HTMLInputElement>('[role="dialog"] input[placeholder="Search people or enter a name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'gae');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await sleep(300);
    expect(apiGet).toHaveBeenCalledWith('/api/repos/1/users?role=assignable&query=gae');
  });

  it('Author falls back to the typed value when the candidates fail', async () => {
    apiGet.mockImplementation(async (path) => {
      if (path.startsWith('/api/repos/1/users?')) throw new ApiError(502, 'x');
      if (path === '/api/repos/1/pulls') return EMPTY_SECTIONS;
      return { items: [], total: 0, end_cursor: null, ignored: [] };
    });
    await mount('fix', true);
    await click(buttonByText('Author'));
    const search = document.querySelector<HTMLInputElement>('[role="dialog"] input[placeholder="Search people or enter a name"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'zed');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await sleep(300);
    const options = [...document.querySelectorAll<HTMLElement>('[data-testid="filter-option"]')].map((o) => o.textContent);
    expect(options).toEqual(['@me', 'Use "zed"']);
  });

  it('Label toggles several labels, quoting a name with spaces, and counts them on the button', async () => {
    await mount('is:open', true);
    await click(buttonByText('Label'));
    await sleep(5);
    const option = (name: string) =>
      [...document.querySelectorAll<HTMLElement>('[data-testid="filter-option"]')].find((o) => o.textContent?.includes(name));
    await click(option('bug'));
    await click(option('good first issue'));
    expect(input().value).toBe('is:open label:bug label:"good first issue"');
    expect(buttonByText('Label: 2')).toBeDefined();
    expect(option('bug')!.getAttribute('aria-pressed')).toBe('true');
    await click(option('bug'));
    expect(input().value).toBe('is:open label:"good first issue"');
  });

  it('State writes its tokens, and Any removes them', async () => {
    await mount('is:draft is:open', true);
    await pick('State', 'Closed');
    expect(input().value).toBe('is:draft is:closed is:unmerged');
    expect(buttonByText('State: ')).toBeUndefined();
    await pick('State', 'Merged');
    expect(input().value).toBe('is:draft is:merged');
    await pick('State', 'Any');
    expect(input().value).toBe('is:draft');
  });

  it('Reviews owns -reviewed-by:@me and leaves other negated tokens', async () => {
    await mount('-reviewed-by:@me -reviewed-by:bob', true);
    await pick('Reviews', 'Approved');
    expect(input().value).toBe('-reviewed-by:bob review:approved');
    await pick('Reviews', 'Not reviewed by you');
    expect(input().value).toBe('-reviewed-by:bob -reviewed-by:@me');
  });

  it('Sort reads as Recently updated without a sort (or with an empty one), and writes best-match explicitly', async () => {
    await mount('fix', true);
    await click(buttonByText('Sort'));
    const selected = () =>
      [...document.querySelectorAll<HTMLElement>('[data-testid="filter-option"]')].filter((o) => o.getAttribute('aria-pressed') === 'true').map((o) => o.textContent!.replace(/^[●☑☐]/, ''));
    expect(selected()).toEqual(['Recently updated']);
    await type('fix sort:');
    expect(selected()).toEqual(['Recently updated']);
    await click(buttonByText('Sort')); // closes the panel
    await pick('Sort', 'Best match');
    expect(input().value).toBe('fix sort:best-match');
    await click(buttonByText('Sort'));
    expect(selected()).toEqual(['Best match']);
  });

  it('Clear removes the owned tokens', async () => {
    await mount('a author:x b author:y', true);
    expect(buttonByText('Author: 2')).toBeDefined();
    await click(buttonByText('Author'));
    await click(buttonByText('Clear'));
    await sleep(5);
    expect(input().value).toBe('a b');
  });

  it('Escape closes an open panel first, and the dialog the next time', async () => {
    await mount('', true);
    await click(buttonByText('Sort'));
    expect(document.querySelector('[data-testid="filter-option"]')).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[data-testid="filter-option"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('in Japanese', () => {
  beforeEach(() => {
    useAppStore.setState({ language: 'ja' });
  });
  afterEach(() => {
    useAppStore.setState({ language: 'en' });
  });

  it('words the search state without spaces around English', async () => {
    searchAnswer = () => ({ items: [pr(1, { review_decision: 'review_required' })], total: 1500, end_cursor: 'c', ignored: ['repo:o/x'] });
    await mount('autor:noi repo:o/x', true);
    await sleep(360);
    expect(text()).toContain('「autor:」はGitHubの絞り込みではないため、文字として検索されます');
    expect(text()).toContain('repo:o/xは選択中のリポジトリのPull Requestに固定しているため無視しました');
    expect(text()).toContain('レビュー待ち');
    expect(text()).toContain('先頭1000件までです');
    expect(buttonByText('さらに読み込む')!.textContent).toBe('さらに読み込む（1500件中1件）');
    expect(buttonByText('作成者')).toBeDefined();
    expect(buttonByText('並び順')).toBeDefined();
  });
});

describe('the dropdowns, in detail', () => {
  const panelSearch = () => document.querySelector<HTMLInputElement>('[role="dialog"] [role="group"] input')!;
  async function typeInPanel(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(panelSearch(), value);
      panelSearch().dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('does not take the Enter that confirms an IME conversion', async () => {
    await mount('fix', true);
    await click(buttonByText('Author'));
    await typeInPanel('たろう');
    await act(async () => {
      panelSearch().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(input().value).toBe('fix');
    await act(async () => {
      panelSearch().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(input().value).toBe('fix author:たろう');
  });

  it('keeps the focus in the Label panel while labels are toggled', async () => {
    await mount('is:open', true);
    await click(buttonByText('Label'));
    await sleep(5);
    const bug = [...document.querySelectorAll<HTMLElement>('[data-testid="filter-option"]')].find((o) => o.textContent?.includes('bug'));
    panelSearch().focus();
    await click(bug);
    expect(input().value).toBe('is:open label:bug');
    expect(document.activeElement).toBe(panelSearch());
  });

  it('offers the typed label when the candidates fail or none match', async () => {
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path) => {
      if (path.startsWith('/api/repos/1/labels?query=wip')) throw new ApiError(502, 'x');
      return base(path);
    });
    await mount('is:open', true);
    await click(buttonByText('Label'));
    await sleep(5);
    await typeInPanel('wip');
    await sleep(330);
    await sleep(20);
    expect(text()).toContain('Could not load labels.');
    const options = [...document.querySelectorAll<HTMLElement>('[data-testid="filter-option"]')];
    expect(options.map((o) => o.textContent)).toEqual(['☐Use "wip"']);
    await click(options[0]);
    expect(input().value).toBe('is:open label:wip');
  });

  it('removes a positive state: token when State is chosen', async () => {
    await mount('state:open fix', true);
    await click(buttonByText('State'));
    const merged = [...document.querySelectorAll<HTMLElement>('[data-testid="filter-option"]')].find((o) => o.textContent?.includes('Merged'));
    await click(merged);
    expect(input().value).toBe('fix is:merged');
  });

  it('puts the focus back on the button when Escape closes the panel', async () => {
    await mount('', true);
    await click(buttonByText('Sort'));
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(buttonByText('Sort'));
  });

  it('tells assistive technology which button is open and which is in use', async () => {
    await mount('author:noi author:mika', true);
    const author = document.querySelector<HTMLButtonElement>('[aria-label="Author: 2 (in use)"]')!;
    expect(author).not.toBeNull();
    expect(author.getAttribute('aria-expanded')).toBe('false');
    await click(author);
    expect(author.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(author.getAttribute('aria-controls')!)).not.toBeNull();
    expect(buttonByText('Sort')!.hasAttribute('aria-label')).toBe(false);
  });
});

describe('the list, in detail', () => {
  it('lists a PR that came on two pages once', async () => {
    searchAnswer = (_q, after) =>
      after === null
        ? { items: [pr(10), pr(9)], total: 3, end_cursor: 'c1', ignored: [] }
        : { items: [pr(9), pr(8)], total: 3, end_cursor: null, ignored: [] };
    await mount('x', true);
    await sleep(350);
    await click(buttonByText('Load more'));
    await sleep(5);
    expect(rows().map((r) => r.getAttribute('aria-label'))).toEqual([
      'Use pull request #10: Title 10',
      'Use pull request #9: Title 9',
      'Use pull request #8: Title 8',
    ]);
  });

  it('keeps the previous rows (dimmed) instead of "Searching…" while the next string loads', async () => {
    searchAnswer = (q) => ({ items: [pr(q === 'x' ? 1 : 2)], total: 1, end_cursor: null, ignored: [] });
    await mount('x', true);
    await sleep(350);
    expect(rows()).toHaveLength(1);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path) => {
      if (path.includes('q=xy')) await gate;
      return base(path);
    });
    await type('xy');
    await sleep(330);
    expect(text()).not.toContain('Searching…');
    expect(document.querySelector('[data-testid="pr-search-results"]')!.getAttribute('aria-busy')).toBe('true');
    expect(rows().map((r) => r.getAttribute('aria-label'))).toEqual(['Use pull request #1: Title 1']);
    await act(async () => release());
    await sleep(20);
    expect(rows().map((r) => r.getAttribute('aria-label'))).toEqual(['Use pull request #2: Title 2']);
  });

  it('ignores an Escape that belongs to an IME conversion', async () => {
    await mount('', true);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows no ignored line and no Load more while the previous rows are on screen', async () => {
    searchAnswer = (q) => ({ items: [pr(1)], total: 50, end_cursor: 'c', ignored: q === 'x' ? ['repo:o/x'] : [] });
    await mount('x', true);
    await sleep(350);
    expect(text()).toContain('repo:o/x ignored');
    expect(buttonByText('Load more')).toBeDefined();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path) => {
      if (path.includes('q=xy')) await gate;
      return base(path);
    });
    await type('xy');
    await sleep(330);
    expect(text()).not.toContain('ignored');
    expect(buttonByText('Load more')).toBeUndefined();
    await act(async () => release());
    await sleep(20);
    expect(buttonByText('Load more')).toBeDefined();
  });

  it('treats # alone as empty: the sections, no search', async () => {
    await mount('', true);
    await type('#');
    await sleep(350);
    expect(searchPaths).toEqual([]);
    expect(text()).toContain('No open pull requests.');
  });

  it('keeps Load more focused while it loads', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    searchAnswer = (_q, after) =>
      after === null
        ? { items: [pr(10)], total: 2, end_cursor: 'c1', ignored: [] }
        : { items: [pr(9)], total: 2, end_cursor: null, ignored: [] };
    await mount('x', true);
    await sleep(350);
    const base = apiGet.getMockImplementation()!;
    apiGet.mockImplementation(async (path) => {
      if (path.includes('after=c1')) await gate;
      return base(path);
    });
    const more = buttonByText('Load more')!;
    more.focus();
    await click(more);
    await sleep(5);
    await click(more); // a second press is ignored
    expect(more.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(more);
    await act(async () => release());
    await sleep(20);

    expect(searchPaths.filter((p) => p.includes('after=c1'))).toHaveLength(1);
    expect(rows()).toHaveLength(2);
  });
});

describe('an open filter panel and presses on dialog layers (Issue #978, §48)', () => {
  const panelOpen = () => document.querySelector('[data-testid="filter-option"]') !== null;
  const press = (el: Element) =>
    act(async () => {
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });

  it('closes on a press on the picker\'s own backdrop, which contains the panel', async () => {
    await mount('', true);
    await click(buttonByText('Sort'));
    expect(panelOpen()).toBe(true);
    await press(document.querySelector('[data-modal-layer]')!);
    expect(panelOpen()).toBe(false);
  });

  it('stays open when a Dialog drawn above takes the press on its Close or its backdrop', async () => {
    await mount('', true);
    await click(buttonByText('Sort'));
    const host = document.createElement('div');
    document.body.appendChild(host);
    const hostRoot = createRoot(host);
    try {
      await act(async () => {
        hostRoot.render(createElement(Dialog, { title: 'Above', onClose: () => {} }, createElement('button', { id: 'above-close' }, 'Close')));
      });
      await press(document.getElementById('above-close')!);
      expect(panelOpen()).toBe(true);
      await press(host.querySelector('[data-modal-layer]')!);
      expect(panelOpen()).toBe(true);
    } finally {
      act(() => hostRoot.unmount());
      host.remove();
    }
    await press(document.body);
    expect(panelOpen()).toBe(false);
  });
});

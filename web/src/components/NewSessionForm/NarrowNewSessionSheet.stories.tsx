import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { PullRequestPreview } from '../../api/types';
import { narrowScreen } from '../../../.storybook/narrow';
import { LOADING } from '../../../.storybook/queryClient';
import type { QuerySeed } from '../../../.storybook/queryClient';
import { OTHER_REPO, PICKER, REPO, SEARCH_ITEMS, searchPage, searchPages } from '../../../.storybook/fixtures';
import { NarrowNewSessionSheet } from './NarrowNewSessionSheet';

const PREVIEW = (number: number): PullRequestPreview => ({
  number,
  title: 'Restore terminal tabs after a restart',
  head_sha: '5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a3928',
  base_ref: 'main',
  head_ref: 'mika/restore-tabs',
  cross_repository: false,
});

const REPOS = [[keys.repos(), [REPO, OTHER_REPO]]] as const;

const meta = {
  title: 'NewSessionForm/NarrowNewSessionSheet',
  component: NarrowNewSessionSheet,
  args: { onOpened: fn(), onClose: fn() },
  parameters: { layout: 'fullscreen', queryData: REPOS },
  beforeEach: () => narrowScreen(),
} satisfies Meta<typeof NarrowNewSessionSheet>;

export default meta;
type Story = StoryObj<typeof meta>;

const SEARCH_INPUT = 'Search pull requests or enter a number';

/** Taps the PR field, types `text` on the search page and presses Enter: the value comes back to the field and the page closes. */
const typeInto = async (canvasElement: HTMLElement, text: string) => {
  const c = within(canvasElement);
  await userEvent.click(c.getByRole('button', { name: /PR URL or number/ }));
  await userEvent.type(await c.findByRole('textbox', { name: SEARCH_INPUT }), `${text}{Enter}`, { delay: 0 });
  await waitFor(() => expect(c.queryByRole('textbox', { name: SEARCH_INPUT })).toBeNull());
};

/** Nothing chosen: the repository select (first), then the PR field showing its placeholder; Open is disabled. */
export const Empty: Story = {
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(c.getByRole('button', { name: 'Open' })).toBeDisabled();
    await expect(c.getByRole('button', { name: /PR URL or number/ })).toHaveTextContent('Number, URL or search');
  },
};
/** A PR URL entered on the search page, of a registered repository: the repository is fixed (no select) and the preview shows the title and `head → base`. */
export const FixedByUrl: Story = {
  parameters: { queryData: [...REPOS, [keys.pullRequestPreview(OTHER_REPO.id, 418), PREVIEW(418)]] },
  play: async ({ canvasElement }) => {
    await typeInto(canvasElement, 'https://github.com/stablyai/orca/pull/418/files');
    const c = within(canvasElement);
    await waitFor(() => expect(c.getByText(/Restore terminal tabs/)).toBeInTheDocument());
    await expect(c.queryByLabelText('Repository')).toBeNull();
    await expect(c.getByRole('button', { name: 'Open' })).toBeEnabled();
  },
};
/** The URL's repository is not registered: say to add it on the Mac; Open stays disabled and nothing is looked up. */
export const Unregistered: Story = {
  play: async ({ canvasElement }) => {
    await typeInto(canvasElement, 'https://github.com/someone/else/pull/9');
    const c = within(canvasElement);
    await expect(c.getByText('Add the repository on your Mac first.')).toBeInTheDocument();
    await expect(c.getByRole('button', { name: 'Open' })).toBeDisabled();
  },
};
/** A number: the repository is chosen with the select (the last one used, else the first). */
export const NumberWithRepositorySelect: Story = {
  parameters: { queryData: [...REPOS, [keys.pullRequestPreview(REPO.id, 418), PREVIEW(418)]] },
  play: async ({ canvasElement }) => {
    await typeInto(canvasElement, '#418');
    const c = within(canvasElement);
    await expect(c.getByLabelText('Repository')).toBeInTheDocument();
    await waitFor(() => expect(c.getByText(/Restore terminal tabs/)).toBeInTheDocument());
  },
};
/** The lookup is in flight: "Looking up PR…", Open disabled. */
export const LookingUp: Story = {
  parameters: { queryData: [...REPOS, [keys.pullRequestPreview(REPO.id, 418), LOADING]] },
  play: async ({ canvasElement }) => {
    await typeInto(canvasElement, '418');
    await expect(within(canvasElement).getByText('Looking up PR…')).toBeInTheDocument();
  },
};
/** The preview cannot be read (a number with no PR): the error shows and Open is disabled. */
export const PreviewError: Story = {
  parameters: { queryData: [...REPOS, [keys.pullRequestPreview(REPO.id, 999), new ApiError(404, 'not found')]] },
  play: async ({ canvasElement }) => {
    await typeInto(canvasElement, '999');
    const c = within(canvasElement);
    await waitFor(() => expect(c.getByText('PR #999 not found')).toBeInTheDocument());
    await expect(c.getByRole('button', { name: 'Open' })).toBeDisabled();
  },
};
/** No repository is registered: the select is disabled and the hint points at the Mac. */
export const NoRepositories: Story = {
  parameters: { queryData: [[keys.repos(), []]] },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('No repositories yet. Add one on your Mac.')).toBeInTheDocument();
  },
};
/** A window between 481px and 799px (a big phone, a small tablet): still the full-screen sheet, not `Dialog`'s 480px frame. */
export const Width600: Story = {
  beforeEach: () => narrowScreen(600),
  play: async ({ canvasElement }) => {
    const frame = within(canvasElement).getByRole('dialog');
    await expect(frame.getBoundingClientRect().width).toBeGreaterThan(480);
  },
};

// -- The search page (Issue #1455, docs/design.md §93 「PR の検索」) ------------------------------------

const openSearch = async (canvasElement: HTMLElement) => {
  const c = within(canvasElement);
  await userEvent.click(c.getByRole('button', { name: /PR URL or number/ }));
  return c.findByRole('textbox', { name: SEARCH_INPUT });
};

const searchSeed = (...pages: ReturnType<typeof searchPage>[]): { queryData: QuerySeed[] } => ({
  queryData: [
    [keys.repos(), [REPO, OTHER_REPO]],
    [keys.pullRequestPicker(REPO.id), PICKER],
    [keys.pullRequestSearch(REPO.id, 'author:@me'), searchPages(...pages)],
  ],
});

/** The field tapped: the search page covers the screen with the three sections of the selected repository, the input focused. */
export const SearchPage: Story = {
  parameters: searchSeed(searchPage(SEARCH_ITEMS, 87, 'c1')),
  play: async ({ canvasElement }) => {
    const input = await openSearch(canvasElement);
    await expect(input).toHaveFocus();
    await expect(within(canvasElement).getByText('Review requested')).toBeInTheDocument();
  },
};
/** A search string: one list of rows and `Load more`; tapping a row puts its number in the field and the page closes. */
export const SearchResults: Story = {
  parameters: {
    queryData: [...searchSeed(searchPage(SEARCH_ITEMS, 87, 'c1')).queryData, [keys.pullRequestPreview(REPO.id, SEARCH_ITEMS[0]!.number), PREVIEW(SEARCH_ITEMS[0]!.number)]],
  },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    const input = await openSearch(canvasElement);
    await userEvent.type(input, 'author:@me', { delay: 0 });
    await expect(await c.findByRole('button', { name: 'Load more (5 of 87)' }, { timeout: 5000 })).toBeInTheDocument();
    await userEvent.click(c.getAllByRole('button', { name: /^Use pull request #/ })[0]!);
    await waitFor(() => expect(c.queryByRole('textbox', { name: SEARCH_INPUT })).toBeNull());
    await expect(c.getByRole('button', { name: /PR URL or number/ })).toHaveTextContent(String(SEARCH_ITEMS[0]!.number));
  },
};
/** A URL typed on the page is not searched: one line says it will be used as typed. */
export const SearchPageUrl: Story = {
  parameters: searchSeed(searchPage(SEARCH_ITEMS, 87, 'c1')),
  play: async ({ canvasElement }) => {
    const input = await openSearch(canvasElement);
    await userEvent.type(input, 'https://github.com/stablyai/orca/pull/12', { delay: 0 });
    await expect(within(canvasElement).getByText('A PR URL. Press Enter to use it.')).toBeInTheDocument();
  },
};

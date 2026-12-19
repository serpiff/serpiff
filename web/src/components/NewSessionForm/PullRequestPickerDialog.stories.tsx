import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import { LOADING } from '../../../.storybook/queryClient';
import type { QuerySeed } from '../../../.storybook/queryClient';
import { PICKER, PICKER_MANY, SEARCH_ITEMS, SEARCH_MORE, pickerEntries, searchPage, searchPages } from '../../../.storybook/fixtures';
import { PullRequestPickerDialog } from './PullRequestPickerDialog';

const REPO_ID = 1;

const meta = {
  title: 'NewSessionForm/PullRequestPickerDialog',
  component: PullRequestPickerDialog,
  args: { repoId: REPO_ID, initialQuery: '', selectAll: true, onClose: fn(), onSubmit: fn(), onOpenSession: fn() },
  argTypes: { repoId: { control: false } },
  parameters: { layout: 'fullscreen', queryData: [[keys.pullRequestPicker(REPO_ID), PICKER]] },
} satisfies Meta<typeof PullRequestPickerDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Three sections; a draft is marked, a PR that already has a session says "created", and a truncated list shows "n of total". */
export const Default: Story = {};
/** Each section holds more than 5 rows: its list is capped at 5 rows and scrolls, with a shadow at the edge that has more. */
export const ManyRows: Story = {
  parameters: { queryData: [[keys.pullRequestPicker(REPO_ID), PICKER_MANY]] },
  play: async ({ canvasElement }) => {
    const lists = within(canvasElement).getAllByTestId('pr-list');
    await expect(lists).toHaveLength(3);
    for (const list of lists) await expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
  },
};
/** The same with the input narrowing by number (`4`): the cap stays 5 rows. */
export const ManyRowsFiltered: Story = {
  args: { initialQuery: '4', selectAll: false },
  parameters: { queryData: [[keys.pullRequestPicker(REPO_ID), PICKER_MANY]] },
  play: async ({ canvasElement }) => {
    const yours = within(within(canvasElement).getByRole('group', { name: 'Yours' })).getByTestId('pr-list');
    await expect(yours.scrollHeight).toBeGreaterThan(yours.clientHeight);
  },
};
const onlyYours = (count: number): Story['parameters'] => ({
  queryData: [
    [
      keys.pullRequestPicker(REPO_ID),
      {
        review_requested: [],
        review_requested_total: 0,
        yours: pickerEntries(300, count, 'My change', 'noi'),
        yours_total: count,
        assigned: [],
        assigned_total: 0,
      },
    ],
  ],
});
/** Exactly 5 rows fit: the list does not scroll. */
export const FiveRows: Story = {
  parameters: onlyYours(5),
  play: async ({ canvasElement }) => {
    const list = within(canvasElement).getByTestId('pr-list');
    await expect(list.scrollHeight).toBe(list.clientHeight);
  },
};
/** A 6th row makes the list scroll. */
export const SixRows: Story = {
  parameters: onlyYours(6),
  play: async ({ canvasElement }) => {
    const list = within(canvasElement).getByTestId('pr-list');
    await expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
  },
};
export const OneSection: Story = {
  parameters: {
    queryData: [[keys.pullRequestPicker(REPO_ID), { ...PICKER, review_requested: [], review_requested_total: 0 }]],
  },
};
export const NoOpenPullRequests: Story = {
  parameters: {
    queryData: [
      [keys.pullRequestPicker(REPO_ID), {
        review_requested: [],
        review_requested_total: 0,
        yours: [],
        yours_total: 0,
        assigned: [],
        assigned_total: 0,
      }],
    ],
  },
};
export const Loading: Story = { parameters: { queryData: [] } };
export const LoadFailed: Story = {
  parameters: { queryData: [[keys.pullRequestPicker(REPO_ID), new ApiError(502, 'GitHub unreachable')]] },
};

const INPUT = 'Search pull requests or enter a number';

/** Opens with the input focused (not the dialog itself). */
export const InputFocused: Story = {
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('textbox', { name: INPUT })).toHaveFocus();
  },
};
/** A typed character opens it with that character in the input. */
export const OpenedByTyping: Story = {
  args: { initialQuery: '4', selectAll: false },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('textbox', { name: INPUT })).toHaveValue('4');
  },
};
/** The number is a prefix match, so `41` keeps #418 and #412 (and drops #420). */
export const FilteredByNumber: Story = {
  args: { initialQuery: '41', selectAll: false },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getAllByRole('button', { name: /^(Use|Open session for) pull request #41/ })).toHaveLength(2);
    await expect(canvas.queryByRole('button', { name: /#420/ })).not.toBeInTheDocument();
  },
};
/** Nothing matches: Enter uses the typed number. */
export const NoMatches: Story = {
  args: { initialQuery: '999', selectAll: false },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('No matches. Press Enter to use #999.')).toBeInTheDocument();
  },
};
/** The typed number is looked up under the input (the lookup is debounced). */
export const PreviewFound: Story = {
  args: { initialQuery: '418', selectAll: false },
  parameters: {
    queryData: [
      [keys.pullRequestPicker(REPO_ID), PICKER],
      [
        keys.pullRequestPreview(REPO_ID, 418),
        {
          number: 418,
          title: 'Restore terminal tabs after a restart',
          head_sha: '5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a3928',
          base_ref: 'main',
          head_ref: 'mika/restore-tabs',
          cross_repository: false,
        },
      ],
    ],
  },
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(within(canvasElement).getByText(/^#418: Restore/)).toBeInTheDocument(), { timeout: 5000 });
  },
};
/** Enter confirms the typed number. */
export const ConfirmWithEnter: Story = {
  args: { initialQuery: '', selectAll: false },
  play: async ({ canvasElement, args }) => {
    await userEvent.type(within(canvasElement).getByRole('textbox', { name: INPUT }), '77{Enter}');
    await expect(args.onSubmit).toHaveBeenCalledWith(77);
  },
};
/** Confirming an empty input empties the field (`null`). */
export const ConfirmEmpty: Story = {
  args: { initialQuery: '5', selectAll: true },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    await userEvent.clear(canvas.getByRole('textbox', { name: INPUT }));
    await userEvent.click(canvas.getByRole('button', { name: 'OK' }));
    await expect(args.onSubmit).toHaveBeenCalledWith(null);
  },
};

// -- Search (Issue #432, docs/design.md §1 「PR の検索」) -----------------------------------

/** A search's cached pages, under the string the input holds (a story opens with `selectAll`, so the input's string is searched at once). */
const searchSeed = (q: string, ...pages: ReturnType<typeof searchPage>[]): Story['parameters'] => ({
  queryData: [
    [keys.pullRequestPicker(REPO_ID), PICKER],
    [keys.pullRequestSearch(REPO_ID, q), searchPages(...pages)],
  ],
});
const searchArgs = (initialQuery: string): Story['args'] => ({ initialQuery, selectAll: true });

/** A string that is not a number searches: one list of two-line rows (labels with GitHub's colors, 3 and `+N`; merged and closed marks; Draft; review decision) and `Load more (5 of 87)`. */
export const SearchResults: Story = {
  args: searchArgs('author:@me'),
  parameters: searchSeed('author:@me', searchPage(SEARCH_ITEMS, 87, 'c1')),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getAllByRole('button', { name: /pull request #/ })).toHaveLength(5);
    await expect(canvas.getByRole('button', { name: 'Load more (5 of 87)' })).toBeInTheDocument();
    await expect(canvas.getByText('+9')).toBeInTheDocument();
  },
};
/** Two pages loaded: the button counts rows loaded so far. */
export const SearchLoadedMore: Story = {
  args: searchArgs('author:@me'),
  parameters: searchSeed('author:@me', searchPage(SEARCH_ITEMS, 87, 'c1'), searchPage(SEARCH_MORE.slice(0, 25), 87, 'c2')),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('button', { name: 'Load more (30 of 87)' })).toBeInTheDocument();
  },
};
/** GitHub serves 1000 results at most: the end of the list says so. */
export const SearchCapped: Story = {
  args: searchArgs('is:open'),
  parameters: searchSeed('is:open', searchPage(SEARCH_ITEMS, 4321, 'c1')),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('Showing only the first 1000.')).toBeInTheDocument();
  },
};
export const SearchNoResults: Story = {
  args: searchArgs('zzz'),
  parameters: searchSeed('zzz', searchPage([], 0, null)),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('No matches.')).toBeInTheDocument();
  },
};
export const SearchLoading: Story = {
  args: searchArgs('author:@me'),
  parameters: { queryData: [[keys.pullRequestPicker(REPO_ID), PICKER], [keys.pullRequestSearch(REPO_ID, 'author:@me'), LOADING]] },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('Searching…')).toBeInTheDocument();
  },
};
/** The list gives way to one line; the input, presets and dropdowns stay. */
export const SearchFailed: Story = {
  args: searchArgs('author:@me'),
  parameters: { queryData: [[keys.pullRequestPicker(REPO_ID), PICKER], [keys.pullRequestSearch(REPO_ID, 'author:@me'), new ApiError(502, 'GitHub unreachable')]] },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('Could not search pull requests.')).toBeInTheDocument();
  },
};
export const SearchRateLimited: Story = {
  args: searchArgs('author:@me'),
  parameters: {
    queryData: [[keys.pullRequestPicker(REPO_ID), PICKER], [keys.pullRequestSearch(REPO_ID, 'author:@me'), new ApiError(502, 'API rate limit exceeded for user ID 1.')]],
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText(/rate limit/)).toBeInTheDocument();
  },
};
/** A key GitHub does not know and a value it does not know become one warning line; the server's `ignored` becomes the other. */
export const SearchWarnings: Story = {
  args: searchArgs('autor:noi repo:other/x is:bogus'),
  parameters: searchSeed('autor:noi repo:other/x is:bogus', searchPage(SEARCH_ITEMS.slice(0, 2), 2, null, ['repo:other/x'])),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText(/"autor:" is not a GitHub filter/)).toBeInTheDocument();
    await expect(canvas.getByText(/repo:other\/x ignored/)).toBeInTheDocument();
  },
};
/** A preset's string in the input lights its chip. */
export const PresetOn: Story = {
  args: searchArgs('is:open review-requested:@me'),
  parameters: searchSeed('is:open review-requested:@me', searchPage(SEARCH_ITEMS.slice(0, 3), 3, null)),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('button', { name: 'Review requested' })).toHaveAttribute('aria-pressed', 'true');
  },
};
/** The same key twice: the button counts them (`Author: 2`), and each dropdown reads the string. */
export const SearchManyFilters: Story = {
  args: searchArgs('author:noi author:mika-dev label:bug is:closed is:unmerged sort:created-asc'),
  parameters: searchSeed('author:noi author:mika-dev label:bug is:closed is:unmerged sort:created-asc', searchPage(SEARCH_ITEMS, 5, null)),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('button', { name: /Author: 2/ })).toBeInTheDocument();
    await expect(canvas.getByRole('button', { name: /^Label/ })).toBeInTheDocument();
  },
};

const dropdownSeedFor = (q: string, ...extra: QuerySeed[]): { queryData: QuerySeed[] } => {
  const base: QuerySeed[] = [
    [keys.pullRequestPicker(REPO_ID), PICKER],
    [keys.pullRequestSearch(REPO_ID, q), searchPages(searchPage(SEARCH_ITEMS.slice(0, 2), 2, null))],
  ];
  return { queryData: [...base, ...extra] };
};
const dropdownSeed = (...extra: QuerySeed[]) => dropdownSeedFor('is:open', ...extra);
const LABELS: QuerySeed = [
  keys.repoLabelCandidates(REPO_ID, ''),
  {
    labels: [
      { name: 'bug', color: 'd73a4a', description: 'Something is not working' },
      { name: 'enhancement', color: 'a2eeef', description: 'New feature or request' },
      { name: 'good first issue', color: '7057ff', description: null },
      { name: 'odd color', color: 'not-a-color', description: 'No usable color: a neutral swatch' },
    ],
  },
];

/** Author: `@me` first; people appear once something is typed (the candidates are asked 250ms after the last key). */
export const DropdownAuthor: Story = {
  args: searchArgs('is:open'),
  parameters: dropdownSeed(),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /^Author/ }));
    await expect(canvas.getByRole('button', { name: '@me' })).toBeInTheDocument();
  },
};
/** Label: the repository's labels in their colors; choosing adds `label:<name>` to the input. */
export const DropdownLabel: Story = {
  args: searchArgs('is:open'),
  parameters: dropdownSeed([
    keys.repoLabelCandidates(REPO_ID, ''),
    {
      labels: [
        { name: 'bug', color: 'd73a4a', description: 'Something is not working' },
        { name: 'enhancement', color: 'a2eeef', description: 'New feature or request' },
        { name: 'good first issue', color: '7057ff', description: null },
      ],
    },
  ]),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /^Label/ }));
    await userEvent.click(await canvas.findByRole('button', { name: /good first issue/ }));
    await expect(canvas.getByRole('textbox', { name: INPUT })).toHaveValue('is:open label:"good first issue"');
  },
};
export const DropdownLabelFailed: Story = {
  args: searchArgs('is:open'),
  parameters: dropdownSeed([keys.repoLabelCandidates(REPO_ID, ''), new ApiError(502, 'GitHub unreachable')]),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /^Label/ }));
    await expect(await canvas.findByText('Could not load labels.')).toBeInTheDocument();
  },
};
export const DropdownReviews: Story = {
  args: searchArgs('is:open'),
  parameters: dropdownSeed(),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /^Reviews/ }));
    await userEvent.click(canvas.getByRole('button', { name: 'Not reviewed by you' }));
    await expect(canvas.getByRole('textbox', { name: INPUT })).toHaveValue('is:open -reviewed-by:@me');
  },
};
export const DropdownState: Story = {
  args: searchArgs('is:open'),
  parameters: dropdownSeed(),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /^State/ }));
    await expect(canvas.getByRole('button', { name: 'Open', pressed: true })).toBeInTheDocument();
  },
};
/** Without a `sort:` (or with an empty one) the dropdown reads Recently updated. */
export const DropdownSort: Story = {
  args: searchArgs('is:open'),
  parameters: dropdownSeed(),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /^Sort/ }));
    await expect(canvas.getByRole('button', { name: 'Recently updated', pressed: true })).toBeInTheDocument();
  },
};

/** Author: what is typed is a row as it is (a Bot is `app/<name>`), then the people GitHub offers for it. */
export const DropdownAuthorTyped: Story = {
  args: searchArgs('is:open'),
  parameters: dropdownSeed([
    keys.repoUserCandidates(REPO_ID, 'mentionable', 'app/github-actions'),
    { users: [{ login: 'github-actions-fan', name: 'A fan', avatar_url: '' }] },
  ]),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /^Author/ }));
    await userEvent.type(canvas.getByRole('textbox', { name: 'Search people or enter a name' }), 'app/github-actions');
    await expect(await canvas.findByRole('button', { name: 'github-actions-fan A fan' }, { timeout: 3000 })).toBeInTheDocument();
    await expect(canvas.getByRole('button', { name: 'Use "app/github-actions"' })).toBeInTheDocument();
  },
};
/** Two labels on in the input: their rows are pressed, each with its color swatch; one label has no usable color. */
export const DropdownLabelSelected: Story = {
  args: searchArgs('label:bug label:"good first issue"'),
  parameters: dropdownSeedFor('label:bug label:"good first issue"', LABELS),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /^Label/ }));
    await expect(await canvas.findByRole('button', { name: /^bug/, pressed: true })).toBeInTheDocument();
    await expect(canvas.getByRole('button', { name: /^good first issue/, pressed: true })).toBeInTheDocument();
    await expect(canvas.getByRole('button', { name: /^enhancement/, pressed: false })).toBeInTheDocument();
  },
};
export const DropdownReviewsSelected: Story = {
  args: searchArgs('is:open review:approved'),
  parameters: dropdownSeedFor('is:open review:approved'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /^Reviews/ }));
    await expect(canvas.getByRole('button', { name: 'Approved', pressed: true })).toBeInTheDocument();
  },
};
export const DropdownStateSelected: Story = {
  args: searchArgs('is:closed is:unmerged'),
  parameters: dropdownSeedFor('is:closed is:unmerged'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /^State/ }));
    await expect(canvas.getByRole('button', { name: 'Closed', pressed: true })).toBeInTheDocument();
  },
};
export const DropdownSortSelected: Story = {
  args: searchArgs('sort:created-asc'),
  parameters: dropdownSeedFor('sort:created-asc'),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /^Sort/ }));
    await expect(canvas.getByRole('button', { name: 'Oldest', pressed: true })).toBeInTheDocument();
  },
};
/** A label whose color is not 6 hex digits is a neutral chip. */
export const SearchLabelWithoutColor: Story = {
  args: searchArgs('is:open'),
  parameters: searchSeed(
    'is:open',
    searchPage([{ ...SEARCH_ITEMS[0]!, labels: [{ name: 'odd color', color: 'not-a-color' }], labels_total: 1 }], 1, null),
  ),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('odd color')).toBeInTheDocument();
  },
};

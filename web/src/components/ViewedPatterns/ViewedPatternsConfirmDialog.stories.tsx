import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import type { ViewedPatternsMatches } from '../../api/types';
import { SESSION_INFO } from '../../../.storybook/fixtures';
import { LOADING } from '../../../.storybook/queryClient';
import { useAppStore } from '../../store';
import { ViewedPatternsConfirmDialog } from './ViewedPatternsConfirmDialog';

const SESSION_ID = SESSION_INFO.id;

const MATCHES: ViewedPatternsMatches = {
  head: SESSION_INFO.head_sha,
  patterns: '*_test.go\n*.snap\n',
  to_mark: [
    { path: 'internal/store/memory_test.go', status: { type: 'added' }, changed_since_viewed: false },
    { path: 'internal/store/store_test.go', status: { type: 'modified' }, changed_since_viewed: true },
    { path: 'web/src/__snapshots__/old.snap', status: { type: 'deleted' }, changed_since_viewed: false },
    {
      path: 'internal/api/handler_test.go',
      status: { type: 'renamed', from: 'internal/api/handlers_test.go', similarity: 91 },
      changed_since_viewed: false,
    },
  ],
  already_viewed: [
    { path: 'internal/store/db_test.go', status: { type: 'modified' }, auto_viewed: false },
    { path: 'web/src/__snapshots__/generated.snap', status: { type: 'added' }, auto_viewed: true },
  ],
};

function seeds(matches: ViewedPatternsMatches | Error | typeof LOADING) {
  return [[keys.viewedPatternsMatches(SESSION_ID, null), matches]] as const;
}

const meta = {
  title: 'ViewedPatterns/ViewedPatternsConfirmDialog',
  component: ViewedPatternsConfirmDialog,
  parameters: { layout: 'fullscreen', queryData: seeds(MATCHES) },
  beforeEach: () => {
    useAppStore.setState({ viewedPatternsDialog: { kind: 'confirm', sessionId: SESSION_ID } });
  },
} satisfies Meta<typeof ViewedPatternsConfirmDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Four files to mark (a changed one has `!`), two already viewed and folded. */
export const Default: Story = {};
/** `Already viewed` opened: a generated file Viewed automatically has the `auto` mark. */
export const AlreadyViewedOpen: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement.ownerDocument.body).findByRole('button', { name: /Already viewed/ }));
  },
};
export const OneFile: Story = {
  parameters: { queryData: seeds({ ...MATCHES, to_mark: [MATCHES.to_mark[0]] }) },
};
/** Nothing left to mark: `No files to mark`, and the button is off. */
export const NoFilesToMark: Story = {
  parameters: { queryData: seeds({ ...MATCHES, to_mark: [] }) },
};
export const NothingMatches: Story = {
  parameters: { queryData: seeds({ ...MATCHES, to_mark: [], already_viewed: [] }) },
};
/** The branch moved under the dialog: the server answers 409 `head_moved` and nothing is marked. The dialog's own matches read goes through the stub too (`'all'`). */
export const HeadMoved: Story = {
  parameters: { stubbedFetch: 'all' },
  beforeEach: () => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
      if (init?.method === 'POST') return json(409, { error: 'head moved', code: 'head_moved' });
      return String(input).includes('/viewed-patterns/matches') ? json(200, MATCHES) : json(404, { error: 'not found' });
    };
    return () => {
      window.fetch = original;
    };
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement.ownerDocument.body).findByRole('button', { name: 'Apply 4' }));
  },
};
export const Loading: Story = { parameters: { queryData: seeds(LOADING) } };

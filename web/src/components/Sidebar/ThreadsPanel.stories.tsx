import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import type { ThreadsInfo } from '../../api/types';
import { inSidebar, withEmptySearch } from '../../../.storybook/decorators';
import { FILES, SESSION_INFO, THREADS_OFF_DIFF, THREADS_REVIEWED, THREADS_UNREVIEWED } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { ThreadsPanel } from './ThreadsPanel';

const SESSION_ID = SESSION_INFO.id;

function seeds(threads: ThreadsInfo) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    [keys.files(SESSION_ID), FILES],
    [keys.threads(SESSION_ID), threads],
  ] as const;
}

const meta = {
  title: 'Sidebar/ThreadsPanel',
  component: ThreadsPanel,
  args: { sessionId: SESSION_ID },
  argTypes: { sessionId: { control: false } },
  parameters: { queryData: seeds(THREADS_REVIEWED) },
  decorators: [inSidebar(340, 520), withEmptySearch],
  beforeEach: () => {
    useAppStore.setState({ threadsFilter: null, lastThreadId: null, threadsPanelOpen: new Set(), threadItemFocus: null });
  },
} satisfies Meta<typeof ThreadsPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

/** After a review: the New filter lists the threads with replies since it (the resolved one and the outdated one included), in the diff's file order. The file-level thread reads `File` and comes first in its file. */
export const Default: Story = {};
/** `Unresolved` leaves out the resolved thread; the pending comment reads `Pending`. */
export const Unresolved: Story = {
  beforeEach: () => {
    useAppStore.setState({ threadsFilter: 'unresolved' });
  },
};
/** `All` lists every thread: Resolved, Outdated (no line: `original_line` is used) and Pending marks. */
export const All: Story = {
  beforeEach: () => {
    useAppStore.setState({ threadsFilter: 'all' });
  },
};
/** No review submitted yet: nothing is New, and the filter starts on Unresolved. */
export const NoReviewYet: Story = { parameters: { queryData: seeds(THREADS_UNREVIEWED) } };
/** `New` without a review says so. */
export const NoReviewYetNew: Story = {
  parameters: { queryData: seeds(THREADS_UNREVIEWED) },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: /^New/ }));
  },
};
/** Every thread is older than the last review. */
export const NothingNew: Story = {
  parameters: {
    queryData: seeds({ ...THREADS_REVIEWED, threads: THREADS_REVIEWED.threads.filter((t) => t.id === 'r3') }),
  },
};
export const Empty: Story = { parameters: { queryData: seeds({ ...THREADS_REVIEWED, threads: [] }) } };
/** Threads on paths the diff does not have read `Not in diff`; picking one opens its card under the item (the same card as in the diff). */
export const NotInDiff: Story = {
  parameters: { queryData: seeds(THREADS_OFF_DIFF) },
  play: async ({ canvasElement }) => {
    const [first] = await within(canvasElement).findAllByTitle('Not in the diff. Open the thread here');
    await userEvent.click(first!);
  },
};

import type { Meta, StoryObj } from '@storybook/react-vite';

import { keys } from '../../api/queries';
import type { MergeInfo } from '../../api/types';
import { SESSION_INFO } from '../../../.storybook/fixtures';
import type { PrAction } from '../../lib/prActions';
import { useAppStore } from '../../store';
import { PrActionDialog } from './PrActionDialog';

const SESSION_ID = SESSION_INFO.id;

const OPEN = {
  state: 'open',
  is_draft: false,
  head_sha: SESSION_INFO.head_sha,
  can_update: true,
  can_close: true,
  can_reopen: true,
} as MergeInfo;

function seeds(merge: MergeInfo) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    [keys.merge(SESSION_ID), merge],
  ] as const;
}

const request = (action: PrAction) => () => {
  useAppStore.setState({ prActionRequest: { sessionId: SESSION_ID, action }, selectedSessionId: SESSION_ID });
  return () => useAppStore.setState({ prActionRequest: null });
};

const meta = {
  title: 'Components/PrActionDialog',
  component: PrActionDialog,
  parameters: { layout: 'fullscreen', queryData: seeds(OPEN) },
  beforeEach: request('draft'),
} satisfies Meta<typeof PrActionDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Convert to draft: a short explanation, then `Convert to draft` / `Cancel`. The button closes the dialog at once; the write goes on in the background (the Details panel's `PrActionsSection`, DetailsPanel stories `PrActionSending` / `PrActionRefused`). */
export const ConvertToDraft: Story = {};
export const ReadyForReview: Story = { parameters: { queryData: seeds({ ...OPEN, is_draft: true }) }, beforeEach: request('ready') };
/** Close is the danger one. */
export const Close: Story = { beforeEach: request('close') };
export const Reopen: Story = { parameters: { queryData: seeds({ ...OPEN, state: 'closed' }) }, beforeEach: request('reopen') };
/** No permission: the reason shows and the button cannot be pressed. */
export const NoPermission: Story = { parameters: { queryData: seeds({ ...OPEN, can_close: false }) }, beforeEach: request('close') };

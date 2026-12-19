import type { Meta, StoryObj } from '@storybook/react-vite';
import { createRef } from 'react';
import { fn } from 'storybook/test';

import { inNoticeList } from '../../../.storybook/decorators';
import type { PrCandidate } from '../../api/types';
import { PrPromoteNoticeView } from './PrPromoteNotice';

const CANDIDATE: PrCandidate = { number: 12, title: 'Fix the parser for nested generics', existing_session_id: null };

const meta = {
  title: 'DiffView/PrPromoteNotice',
  component: PrPromoteNoticeView,
  args: {
    candidate: CANDIDATE,
    conflictSessionId: null,
    busy: false,
    error: null,
    tone: 'warn',
    listCloseRef: createRef<HTMLButtonElement>(),
    onKeep: fn(),
    onSwitch: fn(),
    onOpenExisting: fn(),
  },
  argTypes: { candidate: { control: false }, listCloseRef: { control: false } },
  decorators: [inNoticeList],
} satisfies Meta<typeof PrPromoteNoticeView>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The row: heading, the PR's title and the `Switch…` button. */
export const Row: Story = {};
/** The popover: the kept-marks note and the two choices. */
export const Open: Story = { args: { defaultOpen: true } };
/** A Switch or Keep call is in flight: both buttons are disabled. */
export const OpenBusy: Story = { args: { defaultOpen: true, busy: true } };
/** E.g. a 500 when the PR's base cannot be fetched; the buttons stay pressable. */
export const OpenWithError: Story = {
  args: { defaultOpen: true, error: 'failed to fetch the base of PR #12: origin did not answer' },
};
/** The PR already has its own session: no popover, just `Open that session`. */
export const AlreadyOpen: Story = { args: { candidate: { ...CANDIDATE, existing_session_id: 7 } } };
/** A Switch just failed with a 409 that named the session, before the refetch. */
export const AlreadyOpenFromConflict: Story = { args: { conflictSessionId: 7 } };
export const LongTitle: Story = {
  args: {
    defaultOpen: true,
    candidate: {
      ...CANDIDATE,
      title:
        'Rework the incremental parser so that nested generic arguments, trailing commas and where clauses are all handled without backtracking',
    },
  },
};

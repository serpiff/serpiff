import type { Meta, StoryObj } from '@storybook/react-vite';
import { createRef } from 'react';
import { userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import { inFooterRow } from '../../../.storybook/decorators';
import { SESSIONS, SESSIONS_QUIET, SESSION_INFO } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { SuggestionsFinishedChip } from './SuggestionsFinishedChip';

const open = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
  await userEvent.click(within(canvasElement).getByRole('button', { name: /Suggestions in/ }));
};

// SESSIONS[1] has a run going, [2] and [3] finished runs the reader has not seen.
const UNSEEN = {
  [SESSIONS[2].id]: { runId: 8, status: 'done' as const, comments: 4 },
  [SESSIONS[3].id]: { runId: 9, status: 'failed' as const, comments: 0 },
};

const meta = {
  title: 'DiffView/SuggestionsFinishedChip',
  component: SuggestionsFinishedChip,
  args: { diffPaneRef: createRef<HTMLElement>() },
  argTypes: { diffPaneRef: { control: false } },
  parameters: { layout: 'fullscreen', queryData: [[keys.sessions(), SESSIONS]] },
  decorators: [inFooterRow],
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_INFO.id, suggestionRunUnseen: UNSEEN });
  },
} satisfies Meta<typeof SuggestionsFinishedChip>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Counts the other sessions whose Claude run is going or finished unseen. */
export const Closed: Story = {};
/** The list opens upward from the footer. */
export const Open: Story = { play: open };
/** Nothing running or unseen (docs/design.md §38): the grey `✦ 0`, still, opens nothing. */
export const Empty: Story = {
  parameters: { queryData: [[keys.sessions(), SESSIONS_QUIET]] },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_INFO.id, suggestionRunUnseen: {} });
  },
};
export const OnlyRunning: Story = {
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_INFO.id, suggestionRunUnseen: {} });
  },
  play: open,
};
export const OnlyFinished: Story = {
  beforeEach: () => {
    useAppStore.setState({
      selectedSessionId: SESSION_INFO.id,
      suggestionRunUnseen: UNSEEN,
      suggestionRunSeenRunning: { [SESSIONS[1].id]: 5 },
    });
  },
  play: open,
};

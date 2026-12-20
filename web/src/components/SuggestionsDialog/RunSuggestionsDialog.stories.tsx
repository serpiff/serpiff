import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import {
  FILES,
  BRANCH_INFO,
  SESSION_INFO,
  SUGGESTIONS_IDLE,
  SUGGESTION_RUN_RUNNING,
} from '../../../.storybook/fixtures';
import { RUN_PREFERENCES_KEY } from '../../lib/suggestionPrefs';
import { useAppStore } from '../../store';
import { RunSuggestionsDialog } from './RunSuggestionsDialog';

const SESSION_ID = SESSION_INFO.id;

const meta = {
  title: 'SuggestionsDialog/RunSuggestionsDialog',
  component: RunSuggestionsDialog,
  parameters: {
    layout: 'fullscreen',
    queryData: [
      [keys.session(SESSION_ID), SESSION_INFO],
      [keys.files(SESSION_ID), FILES],
      [keys.suggestions(SESSION_ID), SUGGESTIONS_IDLE],
    ],
  },
  beforeEach: () => {
    // The dialog remembers the last choice in `localStorage`; start clean.
    try {
      localStorage.removeItem(RUN_PREFERENCES_KEY);
    } catch {
      // storage unavailable: the defaults apply anyway
    }
    useAppStore.setState({ suggestionRunDialogOpen: true, selectedSessionId: SESSION_ID });
  },
} satisfies Meta<typeof RunSuggestionsDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
/** Files matching the Viewed patterns are not counted while the skip option is on (the default)... */
const FILES_WITH_PATTERN = [
  ...FILES,
  {
    ...FILES[0]!,
    path: 'vendor/lib/util.go',
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    generated: false,
    viewed_pattern: true,
    added: 4,
    removed: 1,
  },
];
export const SkipsViewedPatternFiles: Story = {
  parameters: {
    queryData: [
      [keys.session(SESSION_ID), SESSION_INFO],
      [keys.files(SESSION_ID), FILES_WITH_PATTERN],
      [keys.suggestions(SESSION_ID), SUGGESTIONS_IDLE],
    ],
  },
};
/** ...and with it off they are, along with generated files. */
export const SkipOff: Story = {
  parameters: SkipsViewedPatternFiles.parameters,
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByLabelText('Skip generated files and files matching the Viewed patterns'));
  },
};
/** A local branch has no pull request: no title / description is sent and nothing could reach GitHub. */
export const LocalBranch: Story = {
  parameters: {
    queryData: [
      [keys.session(BRANCH_INFO.id), BRANCH_INFO],
      [keys.files(BRANCH_INFO.id), FILES],
      [keys.suggestions(BRANCH_INFO.id), SUGGESTIONS_IDLE],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ suggestionRunDialogOpen: true, selectedSessionId: BRANCH_INFO.id });
  },
};
/** The file count is unknown until the file list arrives. */
export const FilesLoading: Story = {
  parameters: {
    queryData: [
      [keys.session(SESSION_ID), SESSION_INFO],
      [keys.suggestions(SESSION_ID), SUGGESTIONS_IDLE],
    ],
  },
};
/** "Custom" asks for the instructions; Run stays disabled until there are some. */
export const CustomPrompt: Story = {
  play: async ({ canvasElement }) => {
    const select = within(canvasElement).getByLabelText('Instructions');
    await userEvent.selectOptions(select, 'custom');
  },
};
/** Over the 8 KiB limit: a hint under the box and Run disabled. */
export const CustomPromptTooLong: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.selectOptions(canvas.getByLabelText('Instructions'), 'custom');
    const box = canvas.getByLabelText('Custom instructions');
    await userEvent.click(box);
    await userEvent.paste('x'.repeat(9000));
  },
};
export const AlreadyRunning: Story = {
  parameters: {
    queryData: [
      [keys.session(SESSION_ID), SESSION_INFO],
      [keys.files(SESSION_ID), FILES],
      [keys.suggestions(SESSION_ID), { ...SUGGESTIONS_IDLE, running: SUGGESTION_RUN_RUNNING }],
    ],
  },
};

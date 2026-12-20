import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';

import { keys } from '../../api/queries';
import { withEmptySearch } from '../../../.storybook/decorators';
import {
  FILES,
  LSP_STATUS,
  QUESTIONS_DONE,
  SESSION_INFO,
  SETUP_OK,
  SUGGESTIONS_DONE,
  SUGGESTION_RUN_RUNNING,
} from '../../../.storybook/fixtures';
import type { RightPanelTab } from '../../lib/rightPanel';
import { DiffSourceContext } from '../../lib/diffSource';
import { useAppStore } from '../../store';
import { RightPanel } from './RightPanel';
import { RightRail } from './RightRail';

const SESSION_ID = SESSION_INFO.id;

function seeds(suggestions = SUGGESTIONS_DONE) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    [keys.files(SESSION_ID), FILES],
    [keys.setup(), SETUP_OK],
    [keys.lspStatus(SESSION_ID), LSP_STATUS],
    [keys.suggestions(SESSION_ID), suggestions],
    [keys.questions(SESSION_ID), QUESTIONS_DONE],
  ] as const;
}

/** The panel with the right rail beside it, as `App` lays them out (§13「レールと 1 区画ずつの表示」). */
function WithRail({ width, hidden = false }: { width: number; hidden?: boolean }) {
  const [railEl, setRailEl] = useState<HTMLElement | null>(null);
  return (
    <div style={{ display: 'flex', justifyContent: 'flex-end', height: 480, background: 'var(--bg)' }}>
      <RightPanel width={width} sessionId={SESSION_ID} hidden={hidden} />
      <div
        ref={setRailEl}
        style={{ flex: '0 0 40px', width: 40, boxSizing: 'border-box', borderLeft: '1px solid var(--border)', background: 'var(--panel-bg)' }}
      />
      <RightRail sessionId={SESSION_ID} railHost={railEl} />
    </div>
  );
}

const meta = {
  title: 'RightPanel/RightPanel',
  component: RightPanel,
  parameters: { layout: 'fullscreen', queryData: seeds() },
  decorators: [withEmptySearch],
  render: (args) => <WithRail width={args.width} hidden={args.hidden} />,
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_ID, rightPanelTab: 'claude' });
  },
} satisfies Meta<typeof RightPanel>;
export default meta;
type Story = StoryObj<typeof meta>;

const open = (tab: RightPanelTab) => () => {
  useAppStore.setState({ selectedSessionId: SESSION_ID, rightPanelTab: tab });
};

/** The heading row (icon, name, close button) and the Claude chat (here the notice for a build without the startup token). */
export const Claude: Story = { args: { width: 420 }, beforeEach: open('claude') };
export const Narrowest: Story = { args: { width: 320 }, beforeEach: open('claude') };
/** The heading has the unprocessed count and `Run…`; the rail icon has the `--ai` dot. */
export const Suggestions: Story = { args: { width: 420 }, beforeEach: open('suggestions') };
/** A run is going: the heading's button shows the spinner. */
export const SuggestionsRunning: Story = {
  args: { width: 420 },
  parameters: { queryData: seeds({ ...SUGGESTIONS_DONE, running: SUGGESTION_RUN_RUNNING }) },
  beforeEach: open('suggestions'),
};
export const Questions: Story = { args: { width: 420 }, beforeEach: open('questions') };
/** Closed: the rail only (the panel stays mounted but hidden, for the tabs' state); the Suggestions icon keeps its dot. */
export const Closed: Story = {
  args: { width: 420, hidden: true },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_ID, rightPanelTab: null });
  },
};
/** Questions is saved but a Commits session hides it: Claude is drawn. */
export const SavedTabHidden: Story = {
  args: { width: 420 },
  decorators: [
    (Story) => (
      <DiffSourceContext.Provider value={{ readOnly: true, commit: 'c'.repeat(40), snapshot: null }}>
        <Story />
      </DiffSourceContext.Provider>
    ),
  ],
  beforeEach: open('questions'),
};

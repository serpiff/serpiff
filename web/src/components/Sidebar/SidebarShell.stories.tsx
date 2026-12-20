import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { keys } from '../../api/queries';
import { withEmptySearch } from '../../../.storybook/decorators';
import {
  CHECKS_MIXED,
  CONVERSATION,
  FILES,
  LSP_STATUS,
  SESSION_INFO,
  QUESTIONS_DONE,
  SETUP_OK,
  SUGGESTIONS_DONE,
} from '../../../.storybook/fixtures';
import { selectDiffCovered, useAppStore } from '../../store';
import { developPanelForm } from '../../lib/developPanel';
import { DevelopScopeProvider } from '../../lib/developScope';
import { useSidebarForm } from '../../lib/sidebarCard';
import { DevelopPanelResizer } from '../Develop/DevelopPanelResizer';
import { SidebarPanels } from './SidebarPanels';
import { SidebarShell } from './SidebarShell';

const SESSION_ID = SESSION_INFO.id;

/**
 * The window of docs/design.md §13「並べる・重ねる」 in miniature: a stand-in header bar across the
 * whole width, then the row under it — the sidebar's shell (the 40px rail and the open panel) and the diff column.
 * The card sits where the docked panel is, right of the rail, over the left of the diff.
 */
function Window() {
  const form = useSidebarForm();
  const width = useAppStore((s) => s.sidebarWidth);
  const diffCovered = useAppStore(selectDiffCovered);
  const [railEl, setRailEl] = useState<HTMLElement | null>(null);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: 560, background: 'var(--bg)', color: 'var(--text)' }}>
      <div style={{ padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--panel-bg)', fontSize: 13 }}>
        header bar, the window's full width, with Refresh and the rest on the right
      </div>
      <div style={{ flex: 1, minHeight: 0, display: 'flex', position: 'relative' }}>
        <SidebarShell form={form} width={width} showRail railRef={setRailEl} covered={diffCovered}>
          <SidebarPanels sessionId={SESSION_ID} railHost={railEl} />
        </SidebarShell>
        <div style={{ flex: 1, minWidth: 0, padding: 16, color: 'var(--text-muted)', fontSize: 13 }}>the diff</div>
      </div>
    </div>
  );
}

/**
 * The Develop screen of docs/design.md §68 in miniature: the worktree list, the chat, then the right panel and the
 * 40px rail at the window's right edge. The card floats left of the rail, over the right of the chat.
 */
function DevelopWindow() {
  const windowWidth = useAppStore((s) => s.windowWidth);
  const listWidth = useAppStore((s) => s.developListWidth);
  const panel = useAppStore((s) => s.developPanel);
  const width = useAppStore((s) => s.developPanelWidth);
  const diffCovered = useAppStore(selectDiffCovered);
  const form = developPanelForm(panel !== null, windowWidth, listWidth, width);
  const [railEl, setRailEl] = useState<HTMLElement | null>(null);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: 560, background: 'var(--bg)', color: 'var(--text)' }}>
      <div style={{ padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--panel-bg)', fontSize: 13 }}>
        header bar with the Merge button at the right end
      </div>
      <div style={{ flex: 1, minHeight: 0, display: 'flex', position: 'relative' }}>
        <div style={{ width: listWidth, flex: 'none', borderRight: '1px solid var(--border)', padding: 12, fontSize: 13 }}>worktree list</div>
        <div style={{ flex: 1, minWidth: 0, padding: 16, color: 'var(--text-muted)', fontSize: 13 }}>the chat</div>
        <SidebarShell side="right" form={form} width={width} showRail railRef={setRailEl} covered={diffCovered} resizer={<DevelopPanelResizer />}>
          <DevelopScopeProvider value>
            <SidebarPanels sessionId={SESSION_ID} railHost={railEl} />
          </DevelopScopeProvider>
        </SidebarShell>
      </div>
    </div>
  );
}

const meta = {
  title: 'Sidebar/SidebarShell',
  component: SidebarShell,
  // The stories draw the whole `Window`, which reads these from the store; the args only satisfy the types.
  args: { form: 'docked', width: 320, children: null },
  argTypes: {
    form: { control: false },
    width: { control: false },
    showRail: { control: false },
    railRef: { control: false },
    pairRef: { control: false },
    covered: { control: false },
    children: { control: false },
  },
  render: () => <Window />,
  decorators: [withEmptySearch],
  parameters: {
    layout: 'fullscreen',
    queryData: [
      [keys.session(SESSION_ID), SESSION_INFO],
      [keys.files(SESSION_ID), FILES],
      [keys.setup(), SETUP_OK],
      [keys.lspStatus(SESSION_ID), LSP_STATUS],
      [keys.conversation(SESSION_ID), CONVERSATION],
      [keys.suggestions(SESSION_ID), SUGGESTIONS_DONE],
      [keys.checks(SESSION_ID), CHECKS_MIXED],
      [keys.questions(SESSION_ID), QUESTIONS_DONE],
    ],
  },
  beforeEach: () => {
    useAppStore.setState({ selectedSessionId: SESSION_ID });
  },
} satisfies Meta<typeof SidebarShell>;

export default meta;
type Story = StoryObj<typeof meta>;

// The shape follows the store (the saved open/closed and the window width, not the browser's), so
// each story fixes both.

/** Open and the window wide enough: beside the diff, with the resizer. */
export const Docked: Story = {
  beforeEach: () => {
    useAppStore.setState({ windowWidth: 1600, sidebarPanel: 'files' });
  },
};
/** Unified needs half the diff width (400px), so the same window that is a card in Split docks. */
export const DockedInUnified: Story = {
  beforeEach: () => {
    useAppStore.setState({ windowWidth: 900, sidebarPanel: 'files', diffLayout: 'unified' });
  },
};
/** Open but too narrow to dock: a card over the diff in the docked panel's place (right of the rail, under the header bar). */
export const Card: Story = {
  beforeEach: () => {
    useAppStore.setState({ windowWidth: 900, sidebarPanel: 'files' });
  },
};
/** A pop-out is open over the diff (not drawn here): the card is covered (dimmed, out of Tab and focus) and still open (§48「ポップアウトとサイドバーのカード」). */
export const CardUnderPopout: Story = {
  beforeEach: () => {
    useAppStore.setState({ windowWidth: 900, sidebarPanel: 'files', conversationDialogOpen: true });
  },
};
/** No panel open, in any width: the rail only (the header bar has the open button). */
export const Closed: Story = {
  beforeEach: () => {
    useAppStore.setState({ windowWidth: 900, sidebarPanel: null });
  },
};

// The Develop screen's right panel (docs/design.md §68): the same shell mirrored, saved apart in `developPanel`.

/** Develop, a window that leaves the chat 400px: the panel beside the chat, resizer on its left edge, the rail at the right edge. */
export const DevelopDocked: Story = {
  render: () => <DevelopWindow />,
  beforeEach: () => {
    useAppStore.setState({ windowWidth: 1600, developPanel: 'checks', developPanelWidth: 360 });
  },
};
/** Develop, too narrow to leave the chat 400px: a card over the right of the chat, left of the rail. */
export const DevelopCard: Story = {
  render: () => <DevelopWindow />,
  beforeEach: () => {
    useAppStore.setState({ windowWidth: 1000, developPanel: 'conversation', developPanelWidth: 360 });
  },
};
/** Develop with no panel open (a fresh install): the rail only. */
export const DevelopClosed: Story = {
  render: () => <DevelopWindow />,
  beforeEach: () => {
    useAppStore.setState({ windowWidth: 1600, developPanel: null });
  },
};

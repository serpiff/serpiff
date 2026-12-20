import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { CallersIcon } from '../Icons/CallersIcon';
import { CallsIcon } from '../Icons/CallsIcon';
import { CommentsIcon } from '../Icons/CommentsIcon';
import { FilesIcon } from '../Icons/FilesIcon';
import { ClaudeIcon } from '../Icons/ClaudeIcon';
import { PuzzleIcon } from '../Icons/PuzzleIcon';
import { QuestionsIcon } from '../Icons/QuestionsIcon';
import { SuggestionsIcon } from '../Icons/SuggestionsIcon';
import { RemoteAccessRailButton } from '../RemoteAccessDialog/RemoteAccessRailButton';
import { SidebarRail } from './SidebarRail';
import railStyles from './SidebarRail.module.css';

const meta = {
  title: 'Sidebar/SidebarRail',
  component: SidebarRail,
  args: {
    items: [
      { id: 'files', tooltip: 'Files 3/12', icon: <FilesIcon size={16} /> },
      { id: 'calls', tooltip: 'Calls', icon: <CallsIcon size={16} /> },
      { id: 'callers', tooltip: 'Usages 5', icon: <CallersIcon size={16} /> },
      { id: 'threads', tooltip: 'Threads 2', icon: <CommentsIcon size={16} />, mark: 'new' },
    ],
    active: 'files',
    onSelect: fn(),
  },
  decorators: [
    (Story) => (
      <div style={{ width: 40, height: 240, margin: 16, borderRight: '1px solid var(--border)', background: 'var(--panel-bg)', color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof SidebarRail>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The open panel's icon has the line on the inner (right) edge. */
export const FilesOpen: Story = {};
/** Closed: no icon is marked. */
export const NothingOpen: Story = { args: { active: null } };
/** Checks failing is red, running yellow; Threads' New is the accent dot; Suggestions' unprocessed dot is `--ai`. */
export const Marks: Story = {
  args: {
    items: [
      { id: 'files', tooltip: 'Files', icon: <FilesIcon size={16} /> },
      { id: 'threads', tooltip: 'Threads 2', icon: <CommentsIcon size={16} />, mark: 'new' },
      { id: 'failing', tooltip: 'Checks ✕ 1', icon: <CommentsIcon size={16} />, mark: 'failing' },
      { id: 'pending', tooltip: 'Checks ● 2', icon: <CommentsIcon size={16} />, mark: 'pending' },
      { id: 'ai', tooltip: 'Suggestions 3', icon: <SuggestionsIcon size={16} />, mark: 'ai' },
    ],
    active: null,
  },
};

/** The right rail: the open tab's line is on the left (inner) edge. */
export const RightSide: Story = {
  args: {
    side: 'right',
    label: 'Right panel tabs',
    items: [
      { id: 'claude', tooltip: 'Claude', icon: <ClaudeIcon size={16} /> },
      { id: 'suggestions', tooltip: 'Suggestions 3', icon: <SuggestionsIcon size={16} />, mark: 'ai' },
      { id: 'questions', tooltip: 'Questions 1', icon: <QuestionsIcon size={16} /> },
    ],
    active: 'suggestions',
  },
};

/** The left rail's bottom group (the phone button, and the Chrome extension button in the app): apart from the panels' icons. */
export const WithFooter: Story = {
  args: {
    // The app's `ChromeExtensionButton` needs the Tauri shell; this is the same button.
    footer: (
      <>
        <RemoteAccessRailButton />
        <button type="button" className={railStyles.railButton} aria-label="Chrome extension" title="Chrome extension">
          <PuzzleIcon size={16} />
        </button>
      </>
    ),
  },
  decorators: [
    (Story) => (
      <div style={{ display: 'flex', flexDirection: 'column', width: 40, height: 240, margin: 16, borderRight: '1px solid var(--border)', background: 'var(--panel-bg)', color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
};

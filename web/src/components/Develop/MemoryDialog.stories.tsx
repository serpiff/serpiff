import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import type { BotMemoryFile, BotMemoryTidy, BotMemoryVersion } from '../../api/types';
import { type MemoryTab, MemoryDialogView, type MemoryDialogViewProps } from './MemoryDialog';
import type { MemoryEdit } from './MemoryFilesPane';

// docs/design.md §84. Storybook has no server: the dialog's view takes what it shows as props, and the stories hold the tab, the chosen file and the edit themselves.
const NOW = new Date(2026, 10, 28, 21, 0);
const AT = (h: number, m: number, day = 28) => new Date(2026, 10, day, h, m).toISOString();

const text = (path: string, content: string, hash: string): BotMemoryFile => ({ path, content, hash, too_large: false, link: false });
const FILES: BotMemoryFile[] = [
  text('SOUL.md', '# Soul\n\nI triage the pull requests that wait on the owner.\n', 's1'),
  text('MEMORY.md', '# Memory\n- 2026-11-20 月曜 9:00 にトリアージ\n- 2026-11-27 main に push しない\n', 'm1'),
  text('memory/ci.md', '- 2026-11-25 CI is flaky on windows\n', 'c1'),
  text('memory/workers.md', '- 2026-11-26 worker i1351 is waiting for review\n', 'w1'),
];

const TIDY: BotMemoryTidy = { enabled: true, last_at: AT(4, 2), last_outcome: 'tidied', error: null, running: false, off_by_failures: false };

const VERSIONS: BotMemoryVersion[] = [
  { id: 3, kind: 'tidy', at: AT(4, 2), path: null, lines_before: 13, lines_after: 8, changed_since: false, removed: [
    { text: '- 2026-11-01 PR #1380 is waiting for review', reason: 'superseded' },
    { text: '- 2026-11-02 PR #1380 is waiting for review', reason: 'duplicate' },
    { text: '- 2026-11-03 token ghp_xxxxxxxx', reason: 'secret' },
  ] },
  { id: 2, kind: 'edit', at: AT(21, 10, 27), path: 'MEMORY.md', lines_before: null, lines_after: null, removed: [], changed_since: true },
  { id: 1, kind: 'delete', at: AT(9, 0, 27), path: 'memory/old.md', lines_before: null, lines_after: null, removed: [], changed_since: true },
];

const noop = fn();
const base = {
  botName: 'triage-bot',
  loadError: null,
  busy: false,
  onClose: fn(),
};

interface StartProps {
  tab?: MemoryTab;
  selected?: string;
  edit?: MemoryEdit | null;
  files?: BotMemoryFile[] | undefined;
  changedOnDisk?: boolean;
  tidy?: BotMemoryTidy | undefined;
  versions?: BotMemoryVersion[] | undefined;
  confirmingId?: number | null;
  error?: string | null;
  restored?: { version: number; changed_since: boolean; skipped: string[] } | null;
  loadError?: string | null;
}

/** The dialog with a tab, a file and an edit of its own. */
function Held({ tab: tab0 = 'files', selected: sel0 = 'MEMORY.md', edit: edit0 = null, files = FILES, changedOnDisk = false, tidy = TIDY, versions = VERSIONS, confirmingId = null, error = null, restored = null, loadError = null }: StartProps) {
  const [tab, setTab] = useState(tab0);
  const [selected, setSelected] = useState(sel0);
  const [edit, setEdit] = useState(edit0);
  const [deleting, setDeleting] = useState(false);
  const props: MemoryDialogViewProps = {
    ...base,
    loadError,
    tab,
    onTab: setTab,
    files: {
      files,
      selected,
      onSelect: (p) => {
        setEdit(null);
        setSelected(p);
      },
      edit,
      changedOnDisk,
      canOverwrite: true,
      onEditStart: () => {
        const f = files?.find((x) => x.path === selected);
        if (f?.content != null) setEdit({ path: selected, text: f.content, original: f.content, base: f.hash, conflict: null });
      },
      onEditText: (t) => setEdit((e) => (e === null ? e : { ...e, text: t })),
      onEditCancel: () => setEdit(null),
      onSave: () => setEdit(null),
      onReload: () => setEdit(null),
      onOverwrite: () => setEdit(null),
      deleting,
      onDeleteAsk: () => setDeleting(true),
      onDeleteConfirm: () => setDeleting(false),
      onDeleteCancel: () => setDeleting(false),
      discarding: false,
      onDiscardYes: noop,
      onDiscardKeep: noop,
      error: tab === 'files' ? error : null,
      busy: false,
      onOpenFolder: noop,
    },
    tidy: {
      tidy,
      versions,
      versionsError: null,
      now: NOW,
      starting: false,
      busy: false,
      onToggle: noop,
      onTidyNow: noop,
      confirmingId,
      onRestoreAsk: noop,
      onRestoreConfirm: noop,
      onRestoreCancel: noop,
      restored,
      error: tab === 'tidy' ? error : null,
    },
  };
  return <MemoryDialogView {...props} />;
}

const meta = {
  title: 'Develop/MemoryDialog',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** MEMORY.md in the monospace view; Edit turns it into a box. */
export const Viewing: Story = {
  render: () => <Held />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.click(dialog.getByRole('button', { name: 'Edit' }));
    await expect(dialog.getByRole('textbox')).toBeInTheDocument();
  },
};

/** Editing a file. */
export const Editing: Story = {
  render: () => <Held edit={{ path: 'MEMORY.md', text: FILES[1].content ?? '', original: FILES[1].content ?? '', base: 'm1', conflict: null }} />,
};

/** The file changed on disk while it was edited (or Save was refused with 409): Reload drops the edit, Overwrite saves it over. */
export const ChangedOnDisk: Story = {
  render: () => <Held changedOnDisk edit={{ path: 'MEMORY.md', text: '# Memory\n- my edit\n', original: FILES[1].content ?? '', base: 'm0', conflict: 0 }} />,
};

/** A file under memory/ can be deleted. */
export const UnderMemoryFolder: Story = {
  render: () => <Held selected="memory/ci.md" />,
};

/** A link and a file over 256KB show no content; Open folder is the way. */
export const TooLarge: Story = {
  render: () => <Held selected="SOUL.md" files={[{ path: 'SOUL.md', content: null, hash: '', too_large: true, link: false }, FILES[1]]} />,
};

/** The save was refused: the memory is too big to keep a version of. */
export const SaveRefused: Story = {
  render: () => <Held edit={{ path: 'MEMORY.md', text: 'x', original: 'y', base: 'm1', conflict: null }} error="The files of memory are too big to keep a version of. Make them smaller in the folder." />,
};

/** The memory is being read. */
export const Loading: Story = {
  render: () => <Held files={undefined} tidy={undefined} />,
};

/** Reading failed. */
export const LoadFailed: Story = {
  render: () => <Held files={undefined} tidy={undefined} loadError="Could not read the memory (HTTP 500)" />,
};

/** The tidy-up tab: the switch, the last result and the history with what each tidy-up removed. */
export const Tidy: Story = {
  render: () => <Held tab="tidy" />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await userEvent.click(dialog.getAllByRole('button', { name: 'Removed lines' })[0]);
    await expect(dialog.getByText(/PR #1380 is waiting for review/, { selector: 'span', exact: false })).toBeInTheDocument();
  },
};

/** A restore is being confirmed; the version is older than later changes, so it says those go too. */
export const ConfirmRestore: Story = {
  render: () => <Held tab="tidy" confirmingId={2} />,
};

/** A restore is done, and one path was not put back. */
export const Restored: Story = {
  render: () => <Held tab="tidy" restored={{ version: 9, changed_since: false, skipped: ['memory/link.md'] }} />,
};

/** A tidy-up is running. */
export const Running: Story = {
  render: () => <Held tab="tidy" tidy={{ ...TIDY, running: true }} />,
};

/** It failed 5 times in a row and turned itself off (the bot's row has the warning until this tab is opened). */
export const OffAfterFailures: Story = {
  render: () => <Held tab="tidy" tidy={{ enabled: false, last_at: AT(4, 2), last_outcome: 'failed', error: 'the run timed out', running: false, off_by_failures: true }} />,
};

/** No tidy-up yet, no history. */
export const NothingYet: Story = {
  render: () => <Held tab="tidy" tidy={{ ...TIDY, last_at: null, last_outcome: null }} versions={[]} />,
};

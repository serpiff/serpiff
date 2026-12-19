import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import type { GithubForm } from '../../lib/botGithub';
import { type GithubRepoChoice, GithubDialogView, type GithubDialogViewProps } from './GithubDialog';

// docs/design.md §81. Storybook has no server: the dialog's view takes what it shows as props, and the stories hold the form themselves.
const NOW = new Date(2026, 10, 28, 21, 0);
const CHECKED = new Date(2026, 10, 28, 20, 12).toISOString();

const REPOS: GithubRepoChoice[] = [
  { id: 1, owner: 'noi', name: 'serpiff', path: '/Users/noi/dev/serpiff' },
  { id: 2, owner: 'noi', name: 'serpiff-examples', path: '/Users/noi/dev/serpiff-examples' },
  { id: 3, owner: 'noi', name: 'sibot', path: '/Users/noi/dev/sibot' },
];

const OFF: GithubForm = { review_requested: false, ci_failed: false, ci_passed: false, comment: false, scope: 'all', selected: [] };

const base: Omit<GithubDialogViewProps, 'form' | 'onForm'> = {
  edited: true,
  botName: 'triage-bot',
  repos: REPOS,
  loadError: null,
  checkedAt: CHECKED,
  error: null,
  saveError: null,
  busy: false,
  now: NOW,
  onSave: fn(),
  onClose: fn(),
};

/** The dialog with a form of its own, as the owner edits it. */
function Edited(props: Partial<GithubDialogViewProps> & { start: GithubForm | undefined }) {
  const { start, ...rest } = props;
  const [form, setForm] = useState(start);
  return <GithubDialogView {...base} {...rest} form={form} onForm={setForm} />;
}

const meta = {
  title: 'Develop/GithubDialog',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

/** Nothing is on yet: the bot is not woken by GitHub. */
export const AllOff: Story = {
  render: () => <Edited start={OFF} checkedAt={null} />,
};

/** Three kinds on, every registered repository. */
export const AllRepositories: Story = {
  render: () => <Edited start={{ ...OFF, review_requested: true, ci_failed: true, comment: true }} />,
};

/** Chosen repositories: the list shows the registered ones, two are checked. */
export const ChosenRepositories: Story = {
  render: () => <Edited start={{ ...OFF, ci_failed: true, comment: true, scope: 'selected', selected: [1, 3] }} />,
};

/** "Choose" with nothing checked while a kind is on: Save is off, with the reason. */
export const NothingChosen: Story = {
  render: () => <Edited start={{ ...OFF, comment: true, scope: 'selected', selected: [] }} />,
  play: async () => {
    const dialog = within(await within(document.body).findByRole('dialog'));
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
    await expect(dialog.getByText('Choose at least one repository.')).toBeInTheDocument();
    await userEvent.click(dialog.getByLabelText('noi/serpiff'));
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled();
  },
};

/** The last look failed for one repository (it was renamed), while the time of the look keeps moving. */
export const LastLookError: Story = {
  render: () => <Edited start={{ ...OFF, ci_failed: true }} error="GitHub answered with noi/new-name, which is not a registered repository (renamed or transferred?)" />,
};

/** A kind is on and the server has not looked yet since it started. */
export const NotCheckedYet: Story = {
  render: () => <Edited start={{ ...OFF, review_requested: true }} checkedAt={null} />,
};

/** The settings are being read. */
export const Loading: Story = {
  render: () => <Edited start={undefined} repos={undefined} checkedAt={null} />,
};

/** Reading the settings failed. */
export const LoadFailed: Story = {
  render: () => <Edited start={undefined} loadError="Could not read the settings (HTTP 500)" checkedAt={null} />,
};

/** Saving is under way: the controls and the buttons wait. */
export const Saving: Story = {
  render: () => <Edited start={{ ...OFF, comment: true }} busy />,
};

/** The server refused the save. */
export const SaveFailed: Story = {
  render: () => <Edited start={{ ...OFF, comment: true, scope: 'selected', selected: [1] }} saveError="Could not save: unknown repository" />,
};

/** No repository is registered: "Choose" has nothing to list. */
export const NoRepositories: Story = {
  render: () => <Edited start={{ ...OFF, comment: true, scope: 'selected', selected: [] }} repos={[]} />,
};

/** The registered repositories could not be read: "choose" says so, "all" can still be saved. */
export const RepositoriesFailed: Story = {
  render: () => <Edited start={{ ...OFF, comment: true, scope: 'selected', selected: [] }} repos={undefined} reposError />,
};

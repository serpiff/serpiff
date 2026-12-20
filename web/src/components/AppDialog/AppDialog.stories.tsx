import type { Meta, StoryObj } from '@storybook/react-vite';

import type { AppDialogItem, AppDialogKind } from '../../lib/tauri';
import { AppDialog } from './AppDialog';

const meta = {
  title: 'Components/AppDialog',
  component: AppDialog,
  parameters: { layout: 'fullscreen' },
  args: { onAnswer: () => {} },
} satisfies Meta<typeof AppDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

const item = (kind: AppDialogKind): AppDialogItem => ({ id: 1, ...kind });

/** The update question: Update Now has the focus, so Enter updates; Escape, ✕ and the backdrop are Later. */
export const UpdateAvailable: Story = {
  args: { item: item({ kind: 'updateAvailable', newVersion: '0.4.14', currentVersion: '0.4.13', chats: 0 }) },
};

/** With conversations that resume after the restart (§67). */
export const UpdateAvailableWithChats: Story = {
  args: { item: item({ kind: 'updateAvailable', newVersion: '0.4.14', currentVersion: '0.4.13', chats: 3 }) },
};

export const UpToDate: Story = { args: { item: item({ kind: 'upToDate', currentVersion: '0.4.13' }) } };

export const UpdateCheckFailed: Story = {
  args: { item: item({ kind: 'updateCheckFailed', error: 'error sending request for url (https://github.com/serpiff/serpiff/releases/latest/download/latest.json)' }) },
};

export const UpdateFailed: Story = {
  args: { item: item({ kind: 'updateFailed', error: 'failed to move the new app into place: Permission denied (os error 13)' }) },
};

export const UpdateNotABundle: Story = { args: { item: item({ kind: 'updateNotABundle' }) } };

export const OpenAtLoginFailed: Story = {
  args: { item: item({ kind: 'openAtLoginFailed', enable: true, error: 'could not write the login item' }) },
};

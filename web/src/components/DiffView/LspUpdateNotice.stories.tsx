import type { Meta, StoryObj } from '@storybook/react-vite';
import { createRef } from 'react';
import { userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import { useAppStore } from '../../store';
import { LspUpdateNoticeRow } from './LspUpdateNotice';

const GO = {
  id: 'go',
  name: 'Go',
  server: 'gopls',
  current: 'v0.23.0',
  latest: 'v0.24.0',
  configuredCommand: null,
  update: { command: 'go install golang.org/x/tools/gopls@latest', latest: 'v0.24.0', note: null },
};
const GO_PLAN = {
  command: 'go install golang.org/x/tools/gopls@latest',
  tool: { name: 'go', path: '/opt/homebrew/bin/go', version: 'go1.25.3' },
  target_dir: '/Users/me/go/bin',
};

const meta = {
  title: 'DiffView/LspUpdateNoticeRow',
  component: LspUpdateNoticeRow,
  args: { language: GO, text: 'gopls v0.24.0 is available', tone: 'info', listCloseRef: createRef<HTMLButtonElement>() },
  argTypes: { language: { control: false }, listCloseRef: { control: false } },
  decorators: [
    (Story) => (
      <div
        style={{
          width: 360,
          margin: 16,
          padding: '6px 10px',
          background: 'var(--panel-bg)',
          border: '1px solid var(--border)',
          borderRadius: 8,
          color: 'var(--text)',
        }}
      >
        <Story />
      </div>
    ),
  ],
  parameters: { queryData: [[keys.lspInstallPlan('go'), GO_PLAN]] },
} satisfies Meta<typeof LspUpdateNoticeRow>;

export default meta;
type Story = StoryObj<typeof meta>;

/** `<server> <new> is available` with what is installed under it, `Later` and `Update…`. */
export const Available: Story = {};
/** `Update…` pressed: the popover with the confirm step (command, tool, restart line). */
export const ConfirmOpen: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Update gopls' }));
  },
};
/** A configured absolute `command` is shown in the confirm step. */
export const ConfirmWithConfiguredCommand: Story = {
  args: { language: { ...GO, configuredCommand: '/opt/tools/bin/gopls' } },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Update gopls' }));
  },
};
/** The update is running: no `Later`, the text says so. */
export const Running: Story = {
  args: { text: 'Updating gopls' },
  beforeEach: () => {
    useAppStore.setState({ lspInstall: { go: { status: 'running', update: GO.update } } });
  },
};
/** The update failed (danger): `Later` is still there to put the row off. */
export const Failed: Story = {
  args: { text: "Couldn't update gopls", tone: 'danger' },
  beforeEach: () => {
    useAppStore.setState({
      lspInstall: { go: { status: 'error', exitCode: 1, outputTail: 'boom', timedOut: false, update: GO.update } },
    });
  },
};

import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { LspInstallStep } from './LspInstallStep';

const meta = {
  title: 'LspInstall/LspInstallStep',
  component: LspInstallStep,
  args: {
    state: { status: 'confirm' },
    serverName: 'gopls',
    displayName: 'Go',
    command: 'go install golang.org/x/tools/gopls@latest',
    tool: { name: 'go', path: '/opt/homebrew/bin/go', version: 'go1.24.2' },
    targetDir: '/Users/me/go/bin',
    installedVersion: null,
    onCancel: fn(),
    onRun: fn(),
  },
  decorators: [
    (Story) => (
      <div
        style={{
          width: 380,
          margin: 16,
          padding: 12,
          background: 'var(--panel-bg)',
          border: '1px solid var(--border)',
          borderRadius: 8,
          color: 'var(--text)',
          fontSize: 12.5,
        }}
      >
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof LspInstallStep>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Confirm: Story = {};
export const ConfirmWithoutDetails: Story = { args: { tool: null, targetDir: null } };
export const Running: Story = { args: { state: { status: 'running' } } };
export const Success: Story = { args: { state: { status: 'success' }, installedVersion: 'v0.18.1' } };
export const Failed: Story = {
  args: {
    state: {
      status: 'error',
      exitCode: 1,
      timedOut: false,
      outputTail: 'go: golang.org/x/tools/gopls@latest: module lookup disabled by GOPROXY=off',
    },
  },
};
export const TimedOut: Story = {
  args: { state: { status: 'error', exitCode: null, timedOut: true, outputTail: '' } },
};
/** A network failure: no exit code, and the message explains the lost connection. */
export const ConnectionLost: Story = {
  args: {
    state: {
      status: 'error',
      exitCode: null,
      timedOut: false,
      outputTail: '',
      lostConnection: true,
    },
  },
};

const UPDATE = { command: 'go install golang.org/x/tools/gopls@latest', latest: 'v0.24.0', note: null };
const RUST_UPDATE = { command: 'rustup update stable-aarch64-apple-darwin', latest: '1.98.1', note: 'rust_toolchain' };

/** Issue #1033: an update of an installed server: the update command, the tool, the restart line; no `Installs to`. */
export const UpdateConfirm: Story = { args: { state: { status: 'confirm', update: UPDATE }, targetDir: null } };
/** Rust's update also updates rustc and cargo (the `rust_toolchain` note). */
export const UpdateConfirmRustToolchain: Story = {
  args: {
    state: { status: 'confirm', update: RUST_UPDATE },
    serverName: 'rust-analyzer',
    displayName: 'Rust',
    tool: { name: 'rustup', path: '/Users/me/.cargo/bin/rustup', version: 'rustup 1.29.0' },
    targetDir: null,
  },
};
/** A configured absolute `command` is shown, so a mismatch with the default install location is seen. */
export const UpdateConfirmConfiguredCommand: Story = {
  args: { state: { status: 'confirm', update: UPDATE }, targetDir: null, configuredCommand: '/opt/tools/bin/gopls' },
};
export const UpdateRunning: Story = { args: { state: { status: 'running', update: UPDATE } } };
export const UpdateSuccess: Story = { args: { state: { status: 'success', update: UPDATE } } };
export const UpdateFailed: Story = {
  args: {
    state: {
      status: 'error',
      exitCode: 1,
      timedOut: false,
      outputTail: 'go: golang.org/x/tools/gopls@latest: module lookup disabled by GOPROXY=off',
      update: UPDATE,
    },
  },
};

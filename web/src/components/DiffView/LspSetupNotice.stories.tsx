import type { Meta, StoryObj } from '@storybook/react-vite';
import { createRef } from 'react';
import { fn, userEvent, within } from 'storybook/test';

import { keys } from '../../api/queries';
import type { LspInstallPlan } from '../../api/types';
import { inNoticeList } from '../../../.storybook/decorators';
import { FILES, LSP_STATUS, SETUP_OK, withDotnetRuntimeMissing, withLanguage } from '../../../.storybook/fixtures';
import { missingLspLanguages } from '../../lib/lspSetupNotice';
import { useAppStore } from '../../store';
import { LspSetupNoticeRow } from './LspSetupNotice';

const PATHS = [...FILES.map((f) => f.path), 'crates/server/src/main.go', 'ios/App.swift', 'src/Main.kt', 'src/Program.cs'];
const STATUS = {
  ...LSP_STATUS,
  languages: {
    ...LSP_STATUS.languages,
    swift: { enabled: true, state: 'ready' as const, reason: null, extensions: ['swift'] },
    kotlin: { enabled: true, state: 'ready' as const, reason: null, extensions: ['kt'] },
    csharp: { enabled: true, state: 'ready' as const, reason: null, extensions: ['cs'] },
  },
};

function missing(...ids: Array<[id: string, state: 'missing' | 'too_old']>) {
  let setup = SETUP_OK;
  for (const [id, state] of ids) setup = withLanguage(setup, id, state, state === 'too_old' ? '4.9.5' : null);
  return missingLspLanguages(setup, STATUS, PATHS, new Set());
}

/** C# `missing` with `dotnet_runtime` (docs/design.md §8 "C#"), optionally beside other missing languages. */
function missingDotnet(...others: Array<[id: string, state: 'missing' | 'too_old']>) {
  let setup = withDotnetRuntimeMissing(SETUP_OK);
  for (const [id, state] of others) setup = withLanguage(setup, id, state, state === 'too_old' ? '4.9.5' : null);
  return missingLspLanguages(setup, STATUS, PATHS, new Set());
}

const TS_PLAN: LspInstallPlan = {
  command: 'npm install -g typescript',
  tool: { name: 'npm', path: '/opt/homebrew/bin/npm', version: '10.9.0' },
  target_dir: '/opt/homebrew/lib/node_modules',
};
const NO_TOOL_PLAN: LspInstallPlan = { command: 'npm install -g typescript', tool: null, target_dir: null };

const clickInstall = async ({ canvasElement }: { canvasElement: HTMLElement }) => {
  await userEvent.click(within(canvasElement).getByRole('button', { name: 'Install…' }));
};

const meta = {
  title: 'DiffView/LspSetupNotice',
  component: LspSetupNoticeRow,
  args: {
    languages: missing(['typescript', 'missing']),
    onDismiss: fn(),
    onCheckAgain: fn(async () => true),
    tone: 'warn',
    listCloseRef: createRef<HTMLButtonElement>(),
  },
  argTypes: { languages: { control: false }, listCloseRef: { control: false } },
  parameters: { queryData: [[keys.lspInstallPlan('typescript'), TS_PLAN], [keys.setup(), withLanguage(SETUP_OK, 'typescript', 'missing')]] },
  decorators: [inNoticeList],
} satisfies Meta<typeof LspSetupNoticeRow>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The row alone, before "Install…" is pressed. */
export const Row: Story = {};
export const RowTwoLanguages: Story = { args: { languages: missing(['typescript', 'missing'], ['go', 'missing']) } };
/** One language, install tool found: the command, "Don't show" and "Install…". */
export const OpenWithTool: Story = { play: clickInstall };
/** The install tool (npm) is not on PATH: only the command to run by hand and "Check again". */
export const OpenWithoutTool: Story = {
  parameters: { queryData: [[keys.lspInstallPlan('typescript'), NO_TOOL_PLAN], [keys.setup(), withLanguage(SETUP_OK, 'typescript', 'missing')]] },
  play: clickInstall,
};
export const OpenTooOld: Story = {
  args: { languages: missing(['typescript', 'too_old']) },
  parameters: { queryData: [[keys.lspInstallPlan('typescript'), TS_PLAN], [keys.setup(), withLanguage(SETUP_OK, 'typescript', 'too_old', '4.9.5')]] },
  play: clickInstall,
};
export const OpenTwoLanguages: Story = {
  args: { languages: missing(['typescript', 'missing'], ['go', 'missing']) },
  parameters: {
    queryData: [
      [keys.lspInstallPlan('typescript'), TS_PLAN],
      [keys.lspInstallPlan('go'), { command: 'go install golang.org/x/tools/gopls@latest', tool: { name: 'go', path: '/opt/homebrew/bin/go', version: 'go1.24.2' }, target_dir: '/Users/me/go/bin' }],
      [keys.setup(), withLanguage(withLanguage(SETUP_OK, 'typescript', 'missing'), 'go', 'missing')],
    ],
  },
  play: clickInstall,
};
/** Issue #1656: neither `npm` nor `go` is on PATH: each heading gets the sentence naming the tool (no status line, no `Install it, then check again:`). */
export const OpenTwoLanguagesWithoutTool: Story = {
  args: { languages: missing(['typescript', 'missing'], ['go', 'missing']) },
  parameters: {
    queryData: [
      [keys.lspInstallPlan('typescript'), NO_TOOL_PLAN],
      [keys.lspInstallPlan('go'), { command: 'go install golang.org/x/tools/gopls@latest', tool: null, target_dir: null }],
      [keys.setup(), withLanguage(withLanguage(SETUP_OK, 'typescript', 'missing'), 'go', 'missing')],
    ],
  },
  play: clickInstall,
};
/** Swift's server ships with the toolchain: no install command to offer. */
export const OpenToolchainServer: Story = {
  args: { languages: missing(['swift', 'missing']) },
  parameters: { queryData: [[keys.setup(), withLanguage(SETUP_OK, 'swift', 'missing')]] },
  play: clickInstall,
};
/** Kotlin has a command to run by hand but no automated install. */
export const OpenManualInstall: Story = {
  args: { languages: missing(['kotlin', 'missing']) },
  parameters: { queryData: [[keys.setup(), withLanguage(SETUP_OK, 'kotlin', 'missing')]] },
  play: clickInstall,
};
/** C# whose server is installed but the .NET 10 runtime is not: the sentence, "Don't show" and "Check again", with no Install… and no command. */
export const OpenDotnetRuntimeMissing: Story = {
  args: { languages: missingDotnet() },
  parameters: { queryData: [[keys.setup(), withDotnetRuntimeMissing(SETUP_OK)]] },
  play: clickInstall,
};
/** The same beside another missing language: a heading and the terse status line each. */
export const OpenDotnetRuntimeMissingTwoLanguages: Story = {
  args: { languages: missingDotnet(['go', 'missing']) },
  parameters: {
    queryData: [
      [keys.lspInstallPlan('go'), { command: 'go install golang.org/x/tools/gopls@latest', tool: { name: 'go', path: '/opt/homebrew/bin/go', version: 'go1.24.2' }, target_dir: '/Users/me/go/bin' }],
      [keys.setup(), withLanguage(withDotnetRuntimeMissing(SETUP_OK), 'go', 'missing')],
    ],
  },
  play: clickInstall,
};
/** Re-checked and the .NET runtime is still absent. */
export const StillNeedsDotnet: Story = {
  args: { languages: missingDotnet() },
  parameters: OpenDotnetRuntimeMissing.parameters,
  play: async (ctx) => {
    await clickInstall(ctx);
    await userEvent.click(within(ctx.canvasElement).getByRole('button', { name: 'Check again' }));
    await within(ctx.canvasElement).findByText('Still needs .NET 10.', undefined, { timeout: 2000 });
  },
};
/** Check again pressed and the re-check not back yet. */
export const Checking: Story = {
  args: { onCheckAgain: fn(() => new Promise<boolean>(() => {})) },
  parameters: OpenWithoutTool.parameters,
  play: async (ctx) => {
    await clickInstall(ctx);
    await userEvent.click(within(ctx.canvasElement).getByRole('button', { name: 'Check again' }));
  },
};
/** Re-checked and the language is still not installed (the line sits left of the buttons). */
export const StillNotFound: Story = {
  parameters: OpenWithoutTool.parameters,
  play: async (ctx) => {
    await clickInstall(ctx);
    await userEvent.click(within(ctx.canvasElement).getByRole('button', { name: 'Check again' }));
    await within(ctx.canvasElement).findByText('Still not found.', undefined, { timeout: 2000 });
  },
};
/** Re-checked and the installed version is still too old. */
export const StillTooOld: Story = {
  args: { languages: missing(['typescript', 'too_old']) },
  parameters: {
    queryData: [[keys.lspInstallPlan('typescript'), NO_TOOL_PLAN], [keys.setup(), withLanguage(SETUP_OK, 'typescript', 'too_old', '4.9.5')]],
  },
  play: async (ctx) => {
    await clickInstall(ctx);
    await userEvent.click(within(ctx.canvasElement).getByRole('button', { name: 'Check again' }));
    await within(ctx.canvasElement).findByText('Still tsc 4.9.5 — 7+ required.', undefined, { timeout: 2000 });
  },
};
/** The re-check itself failed (the server is not answering). */
export const CouldNotCheck: Story = {
  args: { onCheckAgain: fn(async () => false) },
  parameters: OpenWithoutTool.parameters,
  play: async (ctx) => {
    await clickInstall(ctx);
    await userEvent.click(within(ctx.canvasElement).getByRole('button', { name: 'Check again' }));
    await within(ctx.canvasElement).findByText('Could not check — is the server running?', undefined, { timeout: 2000 });
  },
};
export const InstallConfirm: Story = {
  beforeEach: () => {
    useAppStore.setState({ lspInstall: { typescript: { status: 'confirm' } } });
  },
  play: clickInstall,
};
export const InstallRunning: Story = {
  beforeEach: () => {
    useAppStore.setState({ lspInstall: { typescript: { status: 'running' } } });
  },
  play: clickInstall,
};
export const InstallFailed: Story = {
  beforeEach: () => {
    useAppStore.setState({
      lspInstall: {
        typescript: { status: 'error', exitCode: 1, outputTail: 'npm ERR! code EACCES\nnpm ERR! syscall mkdir', timedOut: false },
      },
    });
  },
  play: clickInstall,
};
/**
 * The install finished: `useSetup()` now reports tsc as ok, but the row keeps
 * showing the success while it fades (the timer lives in `runLspInstall`, so
 * here it is a still).
 */
export const InstallSuccess: Story = {
  args: { languages: missingLspLanguages(SETUP_OK, STATUS, PATHS, new Set(), new Set(['typescript'])) },
  parameters: { queryData: [[keys.lspInstallPlan('typescript'), TS_PLAN], [keys.setup(), SETUP_OK]] },
  beforeEach: () => {
    useAppStore.setState({ lspInstall: { typescript: { status: 'success' } } });
  },
  play: clickInstall,
};

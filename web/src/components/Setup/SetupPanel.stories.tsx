import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { keys } from '../../api/queries';
import type { LspInstallPlan, SetupInfo } from '../../api/types';
import { useAppStore } from '../../store';
import { LSP_UPDATES, SETUP_OK, withDotnetRuntimeMissing, withLanguage } from '../../../.storybook/fixtures';
import { SetupPanel } from './SetupPanel';

const INSTALL_PLAN_GO: LspInstallPlan = {
  command: 'go install golang.org/x/tools/gopls@latest',
  tool: { name: 'go', path: '/opt/homebrew/bin/go', version: 'go1.24.2' },
  target_dir: '/Users/me/go/bin',
};

const NOT_READY: SetupInfo = {
  ...SETUP_OK,
  ready: false,
  git: { state: 'ok', version: '2.47.0' },
  gh: { state: 'not_logged_in', version: '2.62.0', token_source: 'gh' },
};

const meta = {
  title: 'Setup/SetupPanel',
  component: SetupPanel,
  args: { info: SETUP_OK, checking: false, onRecheck: fn(), bare: false },
  decorators: [
    (Story) => (
      <div style={{ width: 760, margin: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof SetupPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const AllFound: Story = {};
/** `gh` is installed but not logged in: the one blocking row (the full-screen Setup shows when `ready` is false). */
export const GhNotLoggedIn: Story = { args: { info: NOT_READY } };
export const GitAndGhMissing: Story = {
  args: {
    info: {
      ...SETUP_OK,
      ready: false,
      git: { state: 'missing', version: null },
      gh: { state: 'missing', version: null, token_source: 'gh' },
    },
  },
};
/** Language servers: missing, too old and disabled. Go has an install plan, so it also offers `Install…`. */
export const LanguageServerStates: Story = {
  args: {
    info: withLanguage(
      withLanguage(withLanguage(SETUP_OK, 'go', 'missing'), 'typescript', 'too_old', '4.9.5'),
      'rust',
      'disabled',
    ),
  },
  parameters: { queryData: [[keys.lspInstallPlan('go'), INSTALL_PLAN_GO]] },
};
const noTool = (command: string): LspInstallPlan => ({ command, tool: null, target_dir: null });
// The server's own `install_command`s (`LspLanguage::install_command`); `SETUP_OK` has older words and no Perl.
const TOOL_MISSING_COMMANDS: Record<string, string> = {
  go: 'go install golang.org/x/tools/gopls@latest',
  typescript: 'npm i -g typescript',
  rust: 'rustup component add rust-analyzer',
  csharp: 'dotnet tool install --global roslyn-language-server --prerelease',
  python: 'uv tool install ty@latest',
  perl: 'cargo install --locked perl-lsp',
};
const TOOL_MISSING_INFO: SetupInfo = {
  ...SETUP_OK,
  languages: {
    ...SETUP_OK.languages,
    perl: { ...SETUP_OK.languages.go!, name: 'Perl', server: 'perl-lsp' },
    ...Object.fromEntries(
      Object.entries(TOOL_MISSING_COMMANDS).map(([id, install_command]) => [id, { ...(SETUP_OK.languages[id] ?? { ...SETUP_OK.languages.go!, name: 'Perl', server: 'perl-lsp' }), install_command }]),
    ),
  },
};
/** Issue #1656: the install tool is not on PATH (`go`, `npm`, `rustup`, `dotnet`, `uv`, `cargo`; TypeScript is too old): a `How to install` link and what to install, then what to run. */
export const InstallToolMissing: Story = {
  args: {
    info: ['go', 'rust', 'csharp', 'python', 'perl'].reduce(
      (info, id) => withLanguage(info, id, 'missing'),
      withLanguage(TOOL_MISSING_INFO, 'typescript', 'too_old', '4.9.5'),
    ),
  },
  parameters: {
    queryData: Object.entries(TOOL_MISSING_COMMANDS).map(([id, command]) => [keys.lspInstallPlan(id), noTool(command)]),
  },
};
/** C# `missing` because the .NET 10 runtime is absent: the need, a link to the download page and a line under the row, with no `Install…`. */
export const DotnetRuntimeMissing: Story = { args: { info: withDotnetRuntimeMissing(SETUP_OK) } };
/** The global `[lsp]` switch is off: every language reads disabled (hover for which switch did it: `[lsp] enabled = false in config.toml`). */
export const LspDisabled: Story = {
  args: {
    info: {
      ...SETUP_OK,
      lsp_enabled: false,
      languages: Object.fromEntries(
        Object.entries(SETUP_OK.languages).map(([id, l]) => [id, { ...l, state: 'disabled' as const, version: null }]),
      ),
    },
  },
};
/** `Install…` was pressed on a missing Go server: the row gives way to the install step. */
export const InstallConfirm: Story = {
  args: { info: withLanguage(SETUP_OK, 'go', 'missing') },
  parameters: { queryData: [[keys.lspInstallPlan('go'), INSTALL_PLAN_GO]] },
  beforeEach: () => {
    useAppStore.setState({ lspInstall: { go: { status: 'confirm' } } });
  },
};
const RUST_UPDATE_PLAN: LspInstallPlan = {
  command: 'rustup component add rust-analyzer',
  tool: { name: 'rustup', path: '/Users/me/.cargo/bin/rustup', version: 'rustup 1.29.0' },
  target_dir: null,
};
/** Issue #1033: servers with a newer version read `→ <new> available` and `Update…`; `Check for updates` and `Checked <when>` sit at the section's top right. */
export const UpdatesAvailable: Story = { parameters: { queryData: [[keys.lspUpdates(), LSP_UPDATES]] } };
/** Nothing newer, and no check has finished yet: the button alone. */
export const NeverChecked: Story = {
  parameters: { queryData: [[keys.lspUpdates(), { checked_at: null, checking: false, languages: {} }]] },
};
/** A check is running (here, one the server started itself): `Checking…`, the button is `aria-disabled`. */
export const CheckingForUpdates: Story = {
  parameters: { queryData: [[keys.lspUpdates(), { ...LSP_UPDATES, checking: true }]] },
};
/** `Update…` on Rust: the confirm step with the update command, the tool, the restart line and the toolchain note. */
export const UpdateConfirm: Story = {
  parameters: { queryData: [[keys.lspUpdates(), LSP_UPDATES], [keys.lspInstallPlan('rust'), RUST_UPDATE_PLAN]] },
  beforeEach: () => {
    const rust = LSP_UPDATES.languages.rust!;
    useAppStore.setState({
      lspInstall: { rust: { status: 'confirm', update: { command: rust.update_command, latest: rust.latest, note: rust.note ?? null } } },
    });
  },
};
/** An update is running; the row shows the step with the command. */
export const UpdateRunning: Story = {
  parameters: { queryData: [[keys.lspUpdates(), LSP_UPDATES]] },
  beforeEach: () => {
    const go = LSP_UPDATES.languages.go!;
    useAppStore.setState({ lspInstall: { go: { status: 'running', update: { command: go.update_command, latest: go.latest, note: null } } } });
  },
};
/** The update failed: the output, the command to run by hand, and `Try again…`. */
export const UpdateFailed: Story = {
  parameters: { queryData: [[keys.lspUpdates(), LSP_UPDATES]] },
  beforeEach: () => {
    const go = LSP_UPDATES.languages.go!;
    useAppStore.setState({
      lspInstall: {
        go: {
          status: 'error',
          exitCode: 1,
          timedOut: false,
          outputTail: 'go: golang.org/x/tools/gopls@latest: module lookup disabled by GOPROXY=off',
          update: { command: go.update_command, latest: go.latest, note: null },
        },
      },
    });
  },
};
export const Checking: Story = { args: { checking: true } };
/** The very first probe: nothing to show yet. */
export const FirstCheck: Story = { args: { info: undefined, checking: true } };
/** The first probe has not answered yet (or the server is down): no rows. */
export const CouldNotCheck: Story = { args: { info: undefined } };
/** Inside the Setup dialog, which draws the card and the title itself. */
export const Bare: Story = { args: { bare: true } };
/** TypeScript `too_old` with no version (Windows, the npm shim was not resolved): the hint about pointing `command` at the native `tsc.exe`. */
export const TypeScriptShimUnresolved: Story = {
  args: { info: withLanguage(SETUP_OK, 'typescript', 'too_old', null) },
  parameters: { queryData: [[keys.lspInstallPlan('typescript'), { command: 'npm i -g typescript', tool: null, target_dir: null }]] },
};

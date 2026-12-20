import type { Meta, StoryObj } from '@storybook/react-vite';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { LspInstallPlan } from '../../api/types';
import { LOADING } from '../../../.storybook/queryClient';
import { SETUP_OK, withDotnetRuntimeMissing, withKotlinExpired, withLanguage } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { SetupDialog } from './SetupDialog';

const INSTALL_PLAN_GO: LspInstallPlan = {
  command: 'go install golang.org/x/tools/gopls@latest',
  tool: { name: 'go', path: '/opt/homebrew/bin/go', version: 'go1.24.2' },
  target_dir: '/Users/me/go/bin',
};

const meta = {
  title: 'Setup/SetupDialog',
  component: SetupDialog,
  parameters: { layout: 'fullscreen', queryData: [[keys.setup(), SETUP_OK]] },
  beforeEach: () => {
    useAppStore.setState({ setupOpen: true });
  },
} satisfies Meta<typeof SetupDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const AllFound: Story = {};
export const MissingLanguageServer: Story = {
  parameters: { queryData: [[keys.setup(), withLanguage(SETUP_OK, 'typescript', 'missing')]] },
};
/** Go is missing and has an install plan (`Install…`); Swift is missing and cannot be installed by serpiff (a link or a command); Rust is disabled. */
export const InstallAndHowTo: Story = {
  parameters: {
    queryData: [
      [keys.setup(), withLanguage(withLanguage(withLanguage(SETUP_OK, 'go', 'missing'), 'swift', 'missing'), 'rust', 'disabled')],
      [keys.lspInstallPlan('go'), INSTALL_PLAN_GO],
    ],
  },
};
/** C# `missing` because the .NET 10 runtime is absent (English words in the dialog). */
export const DotnetRuntimeMissing: Story = {
  parameters: { queryData: [[keys.setup(), withDotnetRuntimeMissing(SETUP_OK)]] },
};
/** Kotlin's build has expired (Issue #1639): `Expired (version)` in place of ✓, with the update command on macOS or a link to the releases elsewhere. */
export const KotlinExpired: Story = {
  parameters: { queryData: [[keys.setup(), withKotlinExpired(SETUP_OK)]] },
};
/** `gh` is not logged in: the Required section tells what to run. */
export const GhNotLoggedIn: Story = {
  parameters: {
    queryData: [
      [keys.setup(), { ...SETUP_OK, ready: false, gh: { state: 'not_logged_in', version: '2.62.0', token_source: 'gh' } }],
    ],
  },
};
/** Opening the dialog re-probes: "Checking…" in the header while the rows of the last probe stay. */
export const Checking: Story = {
  parameters: { queryData: [[keys.setup(), SETUP_OK, 'fetching']] },
};
/** The very first probe is in flight: no rows yet. */
export const FirstCheck: Story = { parameters: { queryData: [[keys.setup(), LOADING]] } };
/** The probe failed (the server is not answering). */
export const CouldNotCheck: Story = {
  parameters: { queryData: [[keys.setup(), new ApiError(0, 'Failed to fetch')]] },
};

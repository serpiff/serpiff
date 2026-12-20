import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { SETUP_OK, withDotnetRuntimeMissing, withLanguage } from '../../../.storybook/fixtures';
import { keys } from '../../api/queries';
import type { LspInstallPlan, SetupInfo } from '../../api/types';
import { translate } from '../../i18n';
import { legalVersion } from '../../lib/legal';
import { useAppStore } from '../../store';
import { Confetti } from './Confetti';
import { ConsentStepScreen, LanguagesStepScreen, RequiredStepScreen, StartScreen, WelcomeScreen } from './screens';

// The screens only draw: `Onboarding` owns the flow and `ConsentGate` the requests (docs/design.md §22 「初回起動の案内」).
const meta = {
  title: 'Components/Onboarding',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const noop = fn();

/** The languages the server reports in the real app: ten, so the two columns are even. */
const TEN_LANGUAGES: SetupInfo = {
  ...SETUP_OK,
  languages: {
    ...SETUP_OK.languages,
    cpp: { state: 'ok', version: '19.1.0', command: 'clangd', name: 'C/C++', server: 'clangd', install_command: 'xcode-select --install', install_supported: false, missing_reason: null, expired: false },
    perl: { state: 'ok', version: '1.0.0', command: 'perl-lsp', name: 'Perl', server: 'perl-lsp', install_command: 'cargo install --locked perl-lsp', install_supported: true, missing_reason: null, expired: false },
  },
};

const PLAN = (command: string, tool: string, dir: string): LspInstallPlan => ({
  command,
  tool: { name: tool, path: `/opt/homebrew/bin/${tool}`, version: '1.0.0' },
  target_dir: dir,
});
const PLANS = [
  [keys.lspInstallPlan('go'), PLAN('go install golang.org/x/tools/gopls@latest', 'go', '/Users/me/go/bin')],
  [keys.lspInstallPlan('csharp'), PLAN('dotnet tool install --global roslyn-language-server --prerelease', 'dotnet', '/Users/me/.dotnet/tools')],
  [keys.lspInstallPlan('perl'), PLAN('cargo install --locked perl-lsp', 'cargo', '/Users/me/.cargo/bin')],
] as const;

/** ① The first run opens here. */
export const Welcome: Story = { render: () => <WelcomeScreen onStart={noop} /> };

const consentStep = {
  status: {
    required: true,
    eula_version: legalVersion('eula'),
    privacy_version: legalVersion('privacy'),
    accepted: null,
  },
  recorded: false,
  busy: false,
  error: null,
  stale: false,
  declined: false,
  outdated: false,
  onReload: noop,
  onBack: noop,
  onDecline: noop,
  onNext: noop,
};

/** ② 同意. */
export const Consent: Story = { render: () => <ConsentStepScreen {...consentStep} /> };

/** ② again after ③ and later: the agreement is recorded, so both boxes start on. */
export const ConsentRecorded: Story = {
  render: () => (
    <ConsentStepScreen
      {...consentStep}
      recorded
      status={{ ...consentStep.status, required: false, accepted: { eula_version: consentStep.status.eula_version, privacy_version: consentStep.status.privacy_version, accepted_at: '2026-10-10T00:00:00Z' } }}
    />
  ),
};

/** ② the documents changed while it was open: the boxes were cleared. */
export const ConsentStale: Story = { render: () => <ConsentStepScreen {...consentStep} stale /> };

/** ② the server's versions differ from the bundled texts: only a reload helps. */
export const ConsentOutdated: Story = {
  render: () => (
    <ConsentStepScreen {...consentStep} outdated status={{ ...consentStep.status, eula_version: consentStep.status.eula_version + 1 }} />
  ),
};

/** ② `同意しない` pressed in a browser. */
export const ConsentDeclined: Story = { render: () => <ConsentStepScreen {...consentStep} declined /> };

/** ② recording the agreement failed. */
export const ConsentSaveFailed: Story = {
  render: () => <ConsentStepScreen {...consentStep} error={translate('en', 'consent.error.record', { message: 'disk full' })} />,
};

const setupStep = { info: SETUP_OK, checking: false, onRecheck: noop, onBack: noop, onNext: noop };

/** ③ git and gh are OK. */
export const RequiredReady: Story = { render: () => <RequiredStepScreen {...setupStep} /> };

/** ③ gh is not logged in: `次へ` waits. */
export const RequiredNotReady: Story = {
  render: () => (
    <RequiredStepScreen
      {...setupStep}
      info={{ ...SETUP_OK, ready: false, gh: { state: 'not_logged_in', version: '2.62.0', token_source: 'gh' } }}
    />
  ),
};

/** ③ git and gh are both missing, and a probe is running. */
export const RequiredChecking: Story = {
  render: () => (
    <RequiredStepScreen
      {...setupStep}
      checking
      info={{
        ...SETUP_OK,
        ready: false,
        git: { state: 'missing', version: null },
        gh: { state: 'missing', version: null, token_source: 'gh' },
      }}
    />
  ),
};

/** ③ before the first probe answers. */
export const RequiredFirstCheck: Story = { render: () => <RequiredStepScreen {...setupStep} info={undefined} checking /> };

/** ④ every server there. */
export const LanguagesAllFound: Story = { render: () => <LanguagesStepScreen {...setupStep} info={TEN_LANGUAGES} /> };

const MISSING = withLanguage(
  withLanguage(withLanguage(withLanguage(withLanguage(TEN_LANGUAGES, 'go', 'missing'), 'csharp', 'missing'), 'kotlin', 'missing'), 'swift', 'missing'),
  'typescript',
  'too_old',
  '4.9.5',
);

/** ④ a mix: `Install…`, a link to how to install, a version too old, and servers that are there. */
export const LanguagesMissing: Story = {
  render: () => <LanguagesStepScreen {...setupStep} info={withLanguage(MISSING, 'perl', 'disabled')} />,
  parameters: { queryData: PLANS },
};

/** ④ C# `missing` because the .NET 10 runtime is absent: the need, a link and the line under the row, no `Install…`. */
export const LanguagesDotnetRuntimeMissing: Story = {
  render: () => <LanguagesStepScreen {...setupStep} info={withDotnetRuntimeMissing(TEN_LANGUAGES)} />,
};

/** ④ `Install…` pressed on Go: the row asks first. */
export const LanguagesInstallConfirm: Story = {
  render: () => <LanguagesStepScreen {...setupStep} info={MISSING} />,
  parameters: { queryData: PLANS },
  beforeEach: () => {
    useAppStore.setState({ lspInstall: { go: { status: 'confirm' } } });
  },
};

/** ④ Go installing, and C# done. */
export const LanguagesInstalling: Story = {
  render: () => <LanguagesStepScreen {...setupStep} info={withLanguage(MISSING, 'csharp', 'ok', '5.0.0')} />,
  parameters: { queryData: PLANS },
  beforeEach: () => {
    useAppStore.setState({ lspInstall: { go: { status: 'running' }, csharp: { status: 'success' } } });
  },
};

/** ④ the install failed. */
export const LanguagesInstallFailed: Story = {
  render: () => <LanguagesStepScreen {...setupStep} info={MISSING} />,
  parameters: { queryData: PLANS },
  beforeEach: () => {
    useAppStore.setState({
      lspInstall: { go: { status: 'error', exitCode: 1, outputTail: 'go: module golang.org/x/tools/gopls: not found', timedOut: false } },
    });
  },
};

/** ④ before the first probe answers. */
export const LanguagesFirstCheck: Story = { render: () => <LanguagesStepScreen {...setupStep} info={undefined} checking /> };

/** ⑤ 使い始め, with the confetti (reload the story to see it fall again). */
export const Start: Story = { render: () => <StartScreen busy={false} error={null} onBack={noop} onStart={noop} /> };

/** ⑤ recording the end failed. */
export const StartFailed: Story = {
  render: () => <StartScreen busy={false} error={translate('en', 'onboarding.error.save', { message: 'disk full' })} onBack={noop} onStart={noop} />,
};

/** The confetti alone, over the story's ground. */
export const ConfettiOnly: Story = {
  render: () => (
    <div style={{ position: 'fixed', inset: 0, background: 'var(--bg)' }}>
      <Confetti />
    </div>
  ),
};

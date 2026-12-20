import { describe, expect, it } from 'vitest';

import type { LspStatusResponse, LspUpdates, SetupInfo } from '../api/types';
import { translator } from '../i18n';
import type { Notice } from './headerNotices';
import { missingLspLanguages } from './lspSetupNotice';
import { activeInstallIds, activeUpdates, applyLspUpdateOverrides, lspUpdateNoticeLanguages, runningUpdateIds } from './lspUpdateNotice';
import type { LspInstallUiState, LspUpdateFlow } from './lspInstall';

function lang(name: string, server: string) {
  return {
    state: 'ok' as const,
    version: '1.0.0',
    command: server,
    name,
    server,
    install_command: '',
    install_supported: true,
    missing_reason: null,
    expired: false,
  };
}

const SETUP = {
  ready: true,
  git: { state: 'ok', version: '2' },
  gh: { state: 'ok', version: '2', token_source: 'gh' },
  lsp_enabled: true,
  languages: { go: lang('Go', 'gopls'), python: lang('Python', 'ty'), rust: lang('Rust', 'rust-analyzer') },
} as unknown as SetupInfo;

const STATUS: LspStatusResponse = {
  enabled: true,
  languages: {
    go: { enabled: true, state: 'off', reason: null, extensions: ['go'] },
    python: { enabled: true, state: 'off', reason: null, extensions: ['py'] },
    rust: { enabled: false, state: 'off', reason: null, extensions: ['rs'] },
  },
};

const UPDATES: LspUpdates = {
  checked_at: '2026-11-10T00:12:34Z',
  checking: false,
  languages: {
    python: { current: '0.0.84', latest: '0.0.99', update_command: 'uv tool upgrade ty' },
    go: { current: 'v0.23.0', latest: 'v0.24.0', update_command: 'go install golang.org/x/tools/gopls@latest' },
    rust: { current: '1.97.0', latest: '1.98.1', update_command: 'rustup update stable', note: 'rust_toolchain' },
  },
};

const FILES = ['a.go', 'b.py', 'c.rs'];

describe('lspUpdateNoticeLanguages', () => {
  it('is empty until setup, lsp/status or the updates have loaded', () => {
    expect(lspUpdateNoticeLanguages(UPDATES, undefined, STATUS, FILES, {}, {})).toEqual([]);
    expect(lspUpdateNoticeLanguages(UPDATES, SETUP, undefined, FILES, {}, {})).toEqual([]);
    expect(lspUpdateNoticeLanguages(undefined, SETUP, STATUS, FILES, {}, {})).toEqual([]);
  });

  it('lists the languages with a newer version, sorted by id, with the command and the version they go to', () => {
    const got = lspUpdateNoticeLanguages(UPDATES, SETUP, STATUS, FILES, {}, {});
    // rust is disabled in lsp/status.
    expect(got.map((l) => l.id)).toEqual(['go', 'python']);
    expect(got[0]).toEqual({
      id: 'go',
      name: 'Go',
      server: 'gopls',
      current: 'v0.23.0',
      latest: 'v0.24.0',
      configuredCommand: null,
      update: { command: 'go install golang.org/x/tools/gopls@latest', latest: 'v0.24.0', note: null },
    });
  });

  it('carries the note key', () => {
    const status = { ...STATUS, languages: { ...STATUS.languages, rust: { ...STATUS.languages.rust, enabled: true } } };
    const rust = lspUpdateNoticeLanguages(UPDATES, SETUP, status, FILES, {}, {}).find((l) => l.id === 'rust');
    expect(rust?.update.note).toBe('rust_toolchain');
  });

  it('only lists a language with a changed file in the diff (the missing-server rows\' narrowing)', () => {
    expect(lspUpdateNoticeLanguages(UPDATES, SETUP, STATUS, ['b.py'], {}, {}).map((l) => l.id)).toEqual(['python']);
    expect(lspUpdateNoticeLanguages(UPDATES, SETUP, STATUS, ['README.md'], {}, {})).toEqual([]);
  });

  it('hides a language put off with Later for that version, and shows a newer one again', () => {
    expect(lspUpdateNoticeLanguages(UPDATES, SETUP, STATUS, FILES, { go: 'v0.24.0' }, {}).map((l) => l.id)).toEqual(['python']);
    expect(lspUpdateNoticeLanguages(UPDATES, SETUP, STATUS, FILES, { go: 'v0.23.5' }, {}).map((l) => l.id)).toEqual(['go', 'python']);
  });

  it('keeps a language whose update flow is under way: after the server dropped it, and through Later', () => {
    const flow: LspUpdateFlow = { command: 'go install golang.org/x/tools/gopls@latest', latest: 'v0.24.0', note: null };
    const after: LspUpdates = { ...UPDATES, languages: {} };
    const got = lspUpdateNoticeLanguages(after, SETUP, STATUS, FILES, {}, { go: flow });
    expect(got).toEqual([{ id: 'go', name: 'Go', server: 'gopls', current: null, latest: 'v0.24.0', configuredCommand: null, update: flow }]);
    expect(lspUpdateNoticeLanguages(UPDATES, SETUP, STATUS, FILES, { go: 'v0.24.0' }, { go: flow }).map((l) => l.id)).toContain('go');
  });

  it('still applies the enabled and changed-file gates to a flow under way', () => {
    const flow: LspUpdateFlow = { command: 'x', latest: '2', note: null };
    expect(lspUpdateNoticeLanguages(UPDATES, SETUP, STATUS, ['b.py'], {}, { go: flow }).map((l) => l.id)).toEqual(['python']);
  });
});

describe('the configured command', () => {
  it('is carried when it is an absolute path, and null for a bare command name', () => {
    const setup = { ...SETUP, languages: { ...SETUP.languages, go: { ...SETUP.languages.go!, command: '/opt/tools/gopls' } } } as SetupInfo;
    const got = lspUpdateNoticeLanguages(UPDATES, setup, STATUS, FILES, {}, {});
    expect(got.find((l) => l.id === 'go')?.configuredCommand).toBe('/opt/tools/gopls');
    expect(got.find((l) => l.id === 'python')?.configuredCommand).toBeNull();
  });
});

describe('update flows in the store', () => {
  const UPDATE: LspUpdateFlow = { command: 'go install golang.org/x/tools/gopls@latest', latest: 'v0.24.0', note: null };
  const updating: Record<string, LspInstallUiState> = { go: { status: 'running', update: UPDATE }, python: { status: 'running' } };

  it('splits the store into installs (keepActive) and updates', () => {
    expect([...activeInstallIds(updating)]).toEqual(['python']);
    expect(activeUpdates(updating)).toEqual({ go: UPDATE });
  });

  it('an update under way never makes a "not installed" row for an installed language', () => {
    const setup = { ...SETUP, languages: { ...SETUP.languages } } as SetupInfo;
    // go is ok; with its update flow among the keepActive ids it would appear as an ok-state install row.
    const rows = missingLspLanguages(setup, STATUS, FILES, new Set(), activeInstallIds({ go: updating.go }));
    expect(rows).toEqual([]);
    // A leftover install success of the same language still keeps its own row (unchanged behaviour).
    expect(missingLspLanguages(setup, STATUS, FILES, new Set(), activeInstallIds({ go: { status: 'success' } })).map((r) => r.id)).toEqual(['go']);
  });
});

describe('applyLspUpdateOverrides', () => {
  const t = translator('en');
  const UPDATE: LspUpdateFlow = { command: 'x', latest: 'v0.24.0', note: null };
  const languages = lspUpdateNoticeLanguages(UPDATES, SETUP, STATUS, FILES, {}, {});
  const info = (lang: string): Notice => ({ key: 'lspUpdate', lang, text: `${lang} is available`, tone: 'info' });
  const other: Notice = { key: 'connection', text: 'Live updates off', tone: 'warn' };

  it('words a running and a finished update, keeping the tone', () => {
    const [running] = applyLspUpdateOverrides([info('go')], languages, { go: { status: 'running', update: UPDATE } }, t);
    expect(running).toMatchObject({ text: 'Updating gopls', tone: 'info' });
    const [done] = applyLspUpdateOverrides([info('go')], languages, { go: { status: 'success', update: UPDATE } }, t);
    expect(done.text).toBe('gopls updated');
  });

  it('turns a failed update danger, and words it', () => {
    const failed: LspInstallUiState = { status: 'error', exitCode: 1, outputTail: '', timedOut: false, update: UPDATE };
    expect(applyLspUpdateOverrides([info('go')], languages, { go: failed }, t)[0]).toMatchObject({ text: "Couldn't update gopls", tone: 'danger' });
  });

  it('leaves the other rows, other languages and a non-update flow alone', () => {
    const state = { go: { status: 'running' as const } };
    const notices = [other, info('go'), info('python')];
    expect(applyLspUpdateOverrides(notices, languages, state, t)).toEqual(notices);
    expect(applyLspUpdateOverrides(notices, languages, { go: { status: 'running', update: UPDATE } }, t)[2]).toEqual(info('python'));
  });
});

describe('a language that is not ok has no update row (the install row is its own)', () => {
  const flow: LspUpdateFlow = { command: 'x', latest: '2', note: null };
  const missing = { ...SETUP, languages: { ...SETUP.languages, go: { ...SETUP.languages.go!, state: 'missing' as const } } } as SetupInfo;

  it('drops it from the updates answer, and also when an update flow is left in the store', () => {
    expect(lspUpdateNoticeLanguages(UPDATES, missing, STATUS, FILES, {}, {}).map((l) => l.id)).toEqual(['python']);
    expect(lspUpdateNoticeLanguages(UPDATES, missing, STATUS, FILES, {}, { go: flow }).map((l) => l.id)).toEqual(['python']);
  });
});

describe('a running update (Issue #1033)', () => {
  const flow: LspUpdateFlow = { command: 'x', latest: '2', note: null };
  const missing = { ...SETUP, languages: { ...SETUP.languages, go: { ...SETUP.languages.go!, state: 'missing' as const } } } as SetupInfo;
  const state: Record<string, LspInstallUiState> = {
    go: { status: 'running', update: flow },
    python: { status: 'confirm', update: flow },
    rust: { status: 'running' },
  };

  it('lists only the languages whose update is running', () => {
    expect([...runningUpdateIds(state)]).toEqual(['go']);
  });

  it('keeps the running row though setup reads the server as missing for a moment; not a confirm step', () => {
    const updating = runningUpdateIds(state);
    expect(lspUpdateNoticeLanguages(UPDATES, missing, STATUS, FILES, {}, { go: flow }, updating).map((l) => l.id)).toEqual(['go', 'python']);
    expect(lspUpdateNoticeLanguages(UPDATES, missing, STATUS, FILES, {}, { go: flow }).map((l) => l.id)).toEqual(['python']);
  });

  it('gives the language no "not installed" row (it is passed to missingLspLanguages as excluded)', () => {
    expect(missingLspLanguages(missing, STATUS, FILES, new Set(), new Set()).map((r) => r.id)).toEqual(['go']);
    expect(missingLspLanguages(missing, STATUS, FILES, runningUpdateIds(state), new Set())).toEqual([]);
  });
});

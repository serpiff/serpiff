import { describe, expect, it } from 'vitest';

import { SETUP_OK } from '../../../.storybook/fixtures';
import type { SetupInfo } from '../../api/types';
import { translator } from '../../i18n';
import { requiredRows } from './requiredRows';

function info(overrides: Partial<SetupInfo>): SetupInfo {
  return { ...SETUP_OK, ...overrides };
}
const en = translator('en');
const ja = translator('ja');
const gitEn = (i: SetupInfo) => requiredRows(i, en)[0]!;
const ghEn = (i: SetupInfo) => requiredRows(i, en)[1]!;

const with_ = (git: SetupInfo['git'], gh: SetupInfo['gh']): SetupInfo => ({ ...SETUP_OK, git, gh });

describe('requiredRows', () => {
  it('draws OK rows with the version, and 「ログイン済み」 after gh’s', () => {
    expect(requiredRows(SETUP_OK, ja)).toEqual([
      { name: 'git', mark: 'ok', primary: '2.47.0' },
      { name: 'gh', mark: 'ok', primary: '2.62.0・ログイン済み' },
    ]);
  });

  it('says what is wrong and what to do for a missing git and gh', () => {
    const [git, gh] = requiredRows(
      with_({ state: 'missing', version: null }, { state: 'missing', version: null, token_source: 'gh' }),
      ja,
    );
    expect(git).toMatchObject({ mark: 'bad', primary: 'PATHに見つかりません' });
    expect(git!.guidance!.before).toBe('git-scm.com/downloadsからGitを入れて、再チェックしてください');
    expect(gh!.guidance!.before).toBe('cli.github.comからGitHub CLIを入れて、再チェックしてください');
  });

  it('asks for gh auth login, or for GITHUB_TOKEN, when not logged in', () => {
    const git = { state: 'ok', version: '2.47.0' } as const;
    const [, viaGh] = requiredRows(with_(git, { state: 'not_logged_in', version: '2.62.0', token_source: 'gh' }), ja);
    expect(viaGh).toMatchObject({ primary: '2.62.0・未ログイン', guidance: { command: 'gh auth login' } });
    const [, viaEnv] = requiredRows(with_(git, { state: 'not_logged_in', version: null, token_source: 'env' }), ja);
    expect(viaEnv!.primary).toBe('未ログイン');
    expect(viaEnv!.guidance!.before).toContain('GITHUB_TOKEN');
    expect(viaEnv!.guidance!.command).toBeUndefined();
  });

  it('reads GITHUB_TOKEN as the way gh is OK', () => {
    const git = { state: 'ok', version: '2.47.0' } as const;
    expect(requiredRows(with_(git, { state: 'ok', version: null, token_source: 'env' }), ja)[1]!.primary).toBe('GITHUB_TOKEN設定済み');
  });

  it('has no space between Japanese and English or digits', () => {
    const all = requiredRows(
      with_({ state: 'missing', version: null }, { state: 'not_logged_in', version: '2.62.0', token_source: 'gh' }),
      ja,
    );
    for (const r of all) expect(JSON.stringify(r)).not.toMatch(/[぀-ヿ一-鿿] [A-Za-z0-9]|[A-Za-z0-9] [぀-ヿ一-鿿]/);
  });
});

describe('requiredRows in English: git', () => {
  it('ok: shows the version, required, no guidance', () => {
    const row = gitEn(info({ git: { state: 'ok', version: '2.55.0.windows.5' } }));
    expect(row).toEqual({ name: 'git', mark: 'ok', primary: '2.55.0.windows.5' });
  });

  it('ok with no parseable version falls back to "Found"', () => {
    const row = gitEn(info({ git: { state: 'ok', version: null } }));
    expect(row.primary).toBe('Found');
  });

  it('missing: "Not found on PATH" with install guidance', () => {
    const row = gitEn(info({ git: { state: 'missing', version: null } }));
    expect(row.mark).toBe('bad');
    expect(row.primary).toBe('Not found on PATH');
    expect(row.guidance).toEqual({
      before: 'Install Git from git-scm.com/downloads, then Re-check.',
    });
  });
});

describe('requiredRows in English: gh', () => {
  it('ok (token_source gh): shows the version, no guidance', () => {
    const row = ghEn(info({ gh: { state: 'ok', version: '2.101.0', token_source: 'gh' } }));
    expect(row).toEqual({ name: 'gh', mark: 'ok', primary: '2.101.0' });
  });

  it('ok (token_source env) with a version: shows the version, same as token_source gh', () => {
    const row = ghEn(info({ gh: { state: 'ok', version: '2.101.0', token_source: 'env' } }));
    expect(row.primary).toBe('2.101.0');
  });

  it('ok (token_source env) with no version: "GITHUB_TOKEN set", not the generic "Found"', () => {
    const row = ghEn(info({ gh: { state: 'ok', version: null, token_source: 'env' } }));
    expect(row.primary).toBe('GITHUB_TOKEN set');
  });

  it('not_logged_in (token_source gh): version + "not logged in", gh auth login guidance', () => {
    const row = ghEn(info({ gh: { state: 'not_logged_in', version: '2.101.0', token_source: 'gh' } }));
    expect(row.mark).toBe('bad');
    expect(row.primary).toBe('2.101.0 — not logged in');
    expect(row.guidance).toEqual({
      before: 'Run',
      command: 'gh auth login',
      after: 'in a terminal, then Re-check.',
    });
  });

  it('not_logged_in (token_source env) with a version: GITHUB_TOKEN guidance, no command', () => {
    const row = ghEn(info({ gh: { state: 'not_logged_in', version: '2.101.0', token_source: 'env' } }));
    expect(row.primary).toBe('2.101.0 — not logged in');
    expect(row.guidance).toEqual({
      before: 'Set GITHUB_TOKEN in the environment serpiff runs in, then Re-check.',
    });
  });

  it('not_logged_in (token_source env) with no version: "Not logged in"', () => {
    const row = ghEn(info({ gh: { state: 'not_logged_in', version: null, token_source: 'env' } }));
    expect(row.primary).toBe('Not logged in');
  });

  it('missing (token_source gh): "Not found on PATH" with install guidance', () => {
    const row = ghEn(info({ gh: { state: 'missing', version: null, token_source: 'gh' } }));
    expect(row.mark).toBe('bad');
    expect(row.primary).toBe('Not found on PATH');
    expect(row.guidance).toEqual({
      before: 'Install GitHub CLI from cli.github.com, then Re-check.',
    });
  });
});

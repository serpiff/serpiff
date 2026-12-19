// The required commands' rows, `git` and `gh` (docs/design.md §22 「初回起動の案内」 ③, §18 the Setup
// dialog and the automatic Setup screen), in the UI language (§44): the words come from the
// dictionary through `t`, and the language decides which are used (Japanese draws the version as the
// guide's mock does: `2.81.0・ログイン済み`). The rows are plain data so they are testable without
// rendering (`requiredRows.test.ts`).

import type { SetupInfo } from '../../api/types';
import type { T } from '../../i18n';

/** `ok` is ✓; `bad` (✕) is anything that keeps Re-check from passing: a required tool missing, or `gh` not logged in. */
export type SetupMark = 'ok' | 'bad';

/**
 * Guidance text for a row that isn't `ok`, split into plain data rather than JSX: `before` (and
 * optional `after`) are rendered as plain text — deliberately never a link, even for a guidance
 * line that mentions a URL (see docs/design.md §17 "外部リンク") — `command`, when present, is the
 * one piece rendered inside a `<code>` element.
 */
export interface SetupRowGuidance {
  before: string;
  command?: string;
  after?: string;
}

export interface RequiredRow {
  name: 'git' | 'gh';
  mark: SetupMark;
  /** The version, or what is wrong. */
  primary: string;
  /** What to do about a row that is not OK. */
  guidance?: SetupRowGuidance;
}

export function requiredRows(info: SetupInfo, t: T): RequiredRow[] {
  return [gitRow(info, t), ghRow(info, t)];
}

function gitRow(info: SetupInfo, t: T): RequiredRow {
  const { state, version } = info.git;
  if (state === 'ok') return { name: 'git', mark: 'ok', primary: version ?? t('setup.found') };
  return {
    name: 'git',
    mark: 'bad',
    primary: t('setup.notFound'),
    guidance: { before: t('setup.git.install') },
  };
}

/**
 * `gh`'s row — the one with per-`token_source` branching (see
 * `crates/server/src/routes/setup.rs`'s `assemble`, which the server-side
 * state itself already reflects): with `token_source: 'env'`, the `gh`
 * binary/CLI is never mentioned at all, since it isn't required in that
 * mode — guidance talks about `GITHUB_TOKEN` instead, and an `ok` row says
 * `GITHUB_TOKEN` is set rather than that `gh` is logged in.
 */
function ghRow(info: SetupInfo, t: T): RequiredRow {
  const { state, version, token_source: source } = info.gh;
  if (state === 'ok') {
    if (source === 'env') {
      return { name: 'gh', mark: 'ok', primary: version === null ? t('setup.gh.tokenSet') : t('setup.gh.tokenSetVersion', { version }) };
    }
    return { name: 'gh', mark: 'ok', primary: version === null ? t('setup.gh.loggedIn') : t('setup.gh.loggedInVersion', { version }) };
  }
  if (state === 'not_logged_in') {
    return {
      name: 'gh',
      mark: 'bad',
      primary: version === null ? t('setup.gh.notLoggedIn') : t('setup.gh.notLoggedInVersion', { version }),
      guidance:
        source === 'gh'
          ? { before: t('setup.gh.loginBefore'), command: 'gh auth login', after: t('setup.gh.loginAfter') }
          : { before: t('setup.gh.setToken') },
    };
  }
  // `missing` only ever occurs with `token_source: 'gh'` — the server never
  // reports it for `'env'` (see `assemble`'s own doc), where the `gh`
  // binary isn't required at all.
  return {
    name: 'gh',
    mark: 'bad',
    primary: t('setup.notFound'),
    guidance: { before: t('setup.gh.install') },
  };
}

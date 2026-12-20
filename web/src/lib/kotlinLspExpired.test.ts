// Kotlin's "has expired" row (Issue #1639, docs/design.md §8 "Kotlin" → "期限切れの知らせ"): the row text, the
// description and the command to copy, which differ between macOS and the rest.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { translator } from '../i18n';
import { headerNotices, isKotlinLspExpired, lspFailedNoticeText } from './headerNotices';
import type { GithubSyncNotice } from './headerNotices';
import { KOTLIN_LSP_UPDATE_COMMANDS, lspFailedNoticeCommands, lspFailedNoticeTitle } from './headerNoticeTitles';

const platform = vi.hoisted(() => ({ mac: true }));
vi.mock('./platform', () => ({
  get isMac() {
    return platform.mac;
  },
}));

const t = translator('en');
const ja = translator('ja');
const quietGithubSync: GithubSyncNotice = { state: 'clean', error: null, enabled: false, longPending: false };
const REASON = 'kotlin-lsp has expired';

beforeEach(() => {
  platform.mac = true;
});

describe('isKotlinLspExpired', () => {
  it('needs both Kotlin and the code', () => {
    expect(isKotlinLspExpired('kotlin', 'kotlin_lsp_expired')).toBe(true);
    expect(isKotlinLspExpired('kotlin', null)).toBe(false);
    expect(isKotlinLspExpired('swift', 'kotlin_lsp_expired')).toBe(false);
  });
});

describe('the Kotlin expired row', () => {
  it('says the build has expired instead of "failed"', () => {
    const [notice] = headerNotices('en', 'ok', 'open', quietGithubSync, null, null, [], [], [
      { id: 'kotlin', reason: REASON, code: 'kotlin_lsp_expired' },
    ]);
    expect(notice).toMatchObject({ key: 'lspFailed', lang: 'kotlin', text: 'kotlin-lsp has expired', tone: 'danger' });
    expect(lspFailedNoticeText('kotlin', 'kotlin_lsp_expired', ja)).toBe('kotlin-lspの期限が切れています');
  });

  it('keeps the generic row without the code', () => {
    expect(lspFailedNoticeText('kotlin', null, t)).toBe('Language server failed — Kotlin');
    expect(lspFailedNoticeTitle(REASON, 'kotlin', null, t)).toBe(REASON);
    expect(lspFailedNoticeCommands('kotlin', null)).toBeNull();
  });

  it('on macOS explains and offers the Homebrew command', () => {
    expect(lspFailedNoticeTitle(REASON, 'kotlin', 'kotlin_lsp_expired', t)).toBe(
      'This kotlin-lsp build has expired and no longer starts. Update it, then retry. If you installed it with Homebrew, run:',
    );
    expect(lspFailedNoticeTitle(REASON, 'kotlin', 'kotlin_lsp_expired', ja)).toBe(
      'このkotlin-lspの版は期限が切れていて起動しません。更新してから、再試行してください。Homebrewで入れたなら、次を実行してください：',
    );
    expect(lspFailedNoticeCommands('kotlin', 'kotlin_lsp_expired')).toBe(KOTLIN_LSP_UPDATE_COMMANDS);
    expect(KOTLIN_LSP_UPDATE_COMMANDS).toEqual([
      'brew upgrade --cask kotlin-lsp && xattr -dr com.apple.quarantine "$(brew --prefix)/Caskroom/kotlin-lsp"',
    ]);
  });

  it('elsewhere points to the releases page and offers no command', () => {
    platform.mac = false;
    expect(lspFailedNoticeTitle(REASON, 'kotlin', 'kotlin_lsp_expired', t)).toBe(
      'This kotlin-lsp build has expired and no longer starts. Download a new build from https://github.com/Kotlin/kotlin-lsp/releases, then retry.',
    );
    expect(lspFailedNoticeTitle(REASON, 'kotlin', 'kotlin_lsp_expired', ja)).toBe(
      'このkotlin-lspの版は期限が切れていて起動しません。https://github.com/Kotlin/kotlin-lsp/releasesから新しい版を入れてから、再試行してください。',
    );
    expect(lspFailedNoticeCommands('kotlin', 'kotlin_lsp_expired')).toBeNull();
  });
});

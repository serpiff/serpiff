// The text of the app's dialogs (docs/design.md §48 「アプリ内の確認と知らせ」, §44 「アプリのダイアログの文言（Issue #861）」).
// The sentences are the ones approved in #861 (they were tested in `crates/app` before they moved here).

import { describe, expect, it } from 'vitest';

import { translator } from '../../i18n';
import { appDialogText } from './appDialogText';

const en = (dialog: Parameters<typeof appDialogText>[0]) => appDialogText(dialog, translator('en'), 'en');
const ja = (dialog: Parameters<typeof appDialogText>[0]) => appDialogText(dialog, translator('ja'), 'ja');
const available = (chats: number) => ({ kind: 'updateAvailable' as const, newVersion: '0.2.0', currentVersion: '0.1.0', chats });

describe('appDialogText', () => {
  it('tells the update, and how many conversations resume', () => {
    expect(en(available(0))).toEqual({
      title: 'A new version of serpiff is available',
      body: 'serpiff 0.2.0 is available — you have 0.1.0. serpiff will relaunch to finish the update. Unsent review and comment drafts will be lost.',
    });
    expect(en(available(2)).body).toBe(
      'serpiff 0.2.0 is available — you have 0.1.0. serpiff will relaunch to finish the update. Unsent review and comment drafts will be lost. 2 conversations in progress will resume after the restart.',
    );
    expect(ja(available(0))).toEqual({
      title: 'serpiffの新しい版があります',
      body: '新しい版0.2.0があります（今の版は0.1.0）。アップデートを完了するためにserpiffを再起動します。送信していないレビューとコメントの下書きは失われます',
    });
    expect(ja(available(3)).body).toBe(
      '新しい版0.2.0があります（今の版は0.1.0）。アップデートを完了するためにserpiffを再起動します。送信していないレビューとコメントの下書きは失われます。応答中の会話（3件）は、再起動のあと続きから再開します。',
    );
  });

  it('tells that this is the latest version', () => {
    expect(en({ kind: 'upToDate', currentVersion: '0.1.0' })).toEqual({
      title: "You're up to date",
      body: 'serpiff 0.1.0 is the latest version.',
    });
    expect(ja({ kind: 'upToDate', currentVersion: '0.1.0' })).toEqual({
      title: 'serpiffは最新です',
      body: 'serpiffの0.1.0は最新の版です',
    });
  });

  it('shows the updater\'s own error text under a translated heading', () => {
    expect(en({ kind: 'updateCheckFailed', error: 'timed out' })).toEqual({ title: "Couldn't check for updates", body: 'timed out' });
    expect(ja({ kind: 'updateCheckFailed', error: 'timed out' })).toEqual({ title: 'アップデートを確認できませんでした', body: 'timed out' });
    expect(en({ kind: 'updateFailed', error: 'disk full' })).toEqual({ title: "Couldn't update serpiff", body: 'disk full' });
    expect(ja({ kind: 'updateFailed', error: 'disk full' })).toEqual({ title: 'serpiffをアップデートできませんでした', body: 'disk full' });
  });

  it('refuses outside an installed app under the update failure heading', () => {
    expect(en({ kind: 'updateNotABundle' })).toEqual({
      title: "Couldn't update serpiff",
      body: "This copy of serpiff isn't running from an installed app, so it can't replace itself.",
    });
    expect(ja({ kind: 'updateNotABundle' }).body).toBe('このserpiffはインストールしたアプリから起動していないため、アップデートで置き換えられません');
  });

  it('says whether Open at Login could not be turned on or off', () => {
    expect(en({ kind: 'openAtLoginFailed', enable: true, error: 'no' })).toEqual({
      title: 'serpiff',
      body: "Couldn't turn on Open at Login.\n\nno",
    });
    expect(en({ kind: 'openAtLoginFailed', enable: false, error: 'no' }).body).toBe("Couldn't turn off Open at Login.\n\nno");
    expect(ja({ kind: 'openAtLoginFailed', enable: true, error: 'no' }).body).toBe('「ログイン時に開く」をオンにできませんでした。\n\nno');
    expect(ja({ kind: 'openAtLoginFailed', enable: false, error: 'no' }).body).toBe('「ログイン時に開く」をオフにできませんでした。\n\nno');
  });
});

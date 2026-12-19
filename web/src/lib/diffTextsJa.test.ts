// The Japanese side of the texts `lib/` builds for the diff view (Issue #854): the header notices and their
// descriptions, the language server texts, Storybook and the PR promotion. The English side is in each
// module's own test; here one or two lines per module check the Japanese dictionary is reached with the right
// parameters (docs/design.md §44 "差分の画面の文言").

import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import { headerNotices, lspFailedNoticeText, lspWarningNoticeText, noticesLabel, setupFailedNoticeText } from './headerNotices';
import { connectionTitle, lspFailedNoticeTitle, lspWarningNoticeTitle, worktreeSkippedNoticeTitle } from './headerNoticeTitles';
import { lspInstallFailureLine, lspInstallStatusOverride } from './lspInstall';
import { lspLanguageDescription, lspNoticeChipText, lspNoticeHeading, noToolDescription } from './lspSetupNotice';
import type { LspSetupNoticeLanguage } from './lspSetupNotice';
import { lspStartingLabel, lspStartingText } from './lspStartingText';
import { lspTrustStatusOverride } from './lspTrust';
import { lspTrustChipText, lspTrustDescription, lspTrustHeading, lspTrustProgressVerb } from './lspTrustNotice';
import type { LspTrustNoticeLanguage } from './lspTrustNotice';
import { errorReason, statusReason } from './lspUnavailableText';
import { headerMergeButton } from './mergeDialog';
import { classifyPromoteFailure, prPromoteHeading } from './prPromoteNotice';
import { storybookAbsentReasonText, storybookEmptyMessage, storybookSideStatusText } from './storybook';
import { finishedRunLabel } from './suggestionRunWatch';
import { ApiError } from '../api/client';

const ja = translator('ja');

const GO_MISSING: LspSetupNoticeLanguage = {
  id: 'go',
  state: 'missing',
  name: 'Go',
  server: 'gopls',
  version: null,
  installCommand: 'go install golang.org/x/tools/gopls@latest',
  installSupported: true,
  missingReason: null,
};
const RUST_UNTRUSTED: LspTrustNoticeLanguage = { id: 'rust', name: 'Rust', server: 'rust-analyzer', state: 'untrusted' };
const QUIET_SYNC = { state: 'clean' as const, error: null, enabled: false, longPending: false };

describe('header notices in Japanese', () => {
  it('words the chips and the count label', () => {
    const notices = headerNotices('ja', 'stale', 'closed', QUIET_SYNC, null, null, [GO_MISSING], [RUST_UNTRUSTED]);
    expect(notices.map((n) => n.text)).toEqual(['ワークツリーが遅れています', 'ライブ更新オフ', 'goplsが未インストール', 'Rustの機能がオフ']);
    expect(noticesLabel(notices, ja)).toBe('警告4件');
    expect(noticesLabel([{ key: 'comments', text: '', tone: 'danger' }, ...notices], ja)).toBe('エラー1件、警告4件');
    expect(noticesLabel([], ja)).toBe('お知らせはありません');
  });

  it('words the setup script and language server notices', () => {
    expect(setupFailedNoticeText({ exit_code: 2, reason: null }, ja)).toBe('セットアップスクリプトが失敗しました（終了コード2）');
    expect(lspFailedNoticeText('swift', 'swift_xcode_required', ja)).toBe('SwiftにはXcodeが必要です');
    expect(lspFailedNoticeText('rust', null, ja)).toBe('Rustの言語サーバーが失敗しました');
  });

  it('words the descriptions', () => {
    expect(connectionTitle('open', ja)).toBe('ライブ更新：接続済み');
    expect(worktreeSkippedNoticeTitle('dirty', 'abcdef0123', ja)).toContain('head（abcdef0）へ移動しませんでした');
    expect(lspFailedNoticeTitle(null, 'rust', null, ja)).toBe('理由は報告されていません');
    expect(lspFailedNoticeTitle('boom', 'rust', null, ja)).toBe('boom');
    expect(lspWarningNoticeTitle('java', { kind: 'import_failed', reason: 'out of memory', java_version: '21' }, ja)).toBe(
      'out of memory Javaファイルのホバー、ピーク、Callsが空になるか、不完全になる場合があります。Java 21でjdtlsを動かすにはconfig.tomlの[lsp.servers.java]にargs = ["--java-executable", "<JDK 21>/bin/java"]を追加してください',
    );
  });

  it('words the Unity warning (Issue #715)', () => {
    const unity = (reason: string | null) => ({ kind: 'unity_editor_missing' as const, reason, java_version: null });
    expect(lspWarningNoticeText('csharp', 'unity_editor_missing', ja)).toBe('Unityの型が解決されていません');
    expect(lspWarningNoticeTitle('csharp', unity("Unity 6000.0.9f1 isn't installed"), ja)).toBe(
      "Unity 6000.0.9f1 isn't installed。ホバー、ピーク、CallsでUnityの型（MonoBehaviourなど）やパッケージを表示できません。このリポジトリの型は表示できます",
    );
    expect(lspWarningNoticeTitle('csharp', unity(null), ja)).toBe(
      'Unityがインストールされていません。ホバー、ピーク、CallsでUnityの型（MonoBehaviourなど）やパッケージを表示できません。このリポジトリの型は表示できます',
    );
  });
});

describe('language server texts in Japanese', () => {
  it('words the starting texts and the unavailable reasons', () => {
    expect(lspStartingText(true, ja)).toBe('ワークツリーを準備しています…');
    expect(lspStartingLabel('setup', ja)).toBe('セットアップスクリプトを実行しています');
    const status = { enabled: true, preparing: false, worktree_unassigned: false, languages: { go: { enabled: true, state: 'failed' as const, reason: 'x' } } };
    expect(statusReason(status, 'go', ja)?.text).toBe('Goの言語サーバーが失敗しました');
    expect(errorReason(new ApiError(504, 'timeout'), 'go', ja)?.text).toBe('言語サーバーがタイムアウトしました');
  });

  it('words the setup notice', () => {
    expect(lspNoticeChipText([GO_MISSING], ja)).toBe('goplsが未インストール');
    expect(lspNoticeHeading([GO_MISSING], ja)).toBe('goplsはインストールされていません');
    expect(lspLanguageDescription(GO_MISSING, ja)).toBe('Goファイルのホバー、ピーク、Callsにはgoplsが必要です');
    expect(noToolDescription(GO_MISSING, { tool: null }, ja)).toContain('serpiffはPATHに`go`を見つけられないため、goplsをインストールできません。Goをインストールしてから');
  });

  it('words the install and trust texts', () => {
    expect(lspInstallStatusOverride('gopls', { status: 'running' }, ja)).toBe('goplsをインストールしています');
    expect(lspInstallFailureLine('go install x', 1, false, ja)).toBe('goがステータス1で終了しました');
    expect(lspTrustChipText([RUST_UNTRUSTED], 'ja')).toBe('Rustの機能がオフ');
    expect(lspTrustHeading([RUST_UNTRUSTED], 'ja')).toBe('Rustの機能はこのPRでオフです');
    expect(lspTrustStatusOverride([{ server: 'rust-analyzer', state: 'starting' }], { status: 'started', languageIds: ['rust'] }, 'ja')).toBe(
      'rust-analyzerを起動しています',
    );
    expect(lspTrustDescription(RUST_UNTRUSTED, ja)).toContain('rust-analyzerが必要です');
    expect(lspTrustProgressVerb(RUST_UNTRUSTED, ja)).toBe('インデックスを作成しています');
  });
});

describe('other diff view texts in Japanese', () => {
  it('words Storybook, the merge button, the PR promotion and the finished run', () => {
    expect(storybookSideStatusText('building', ja)).toBe('ビルドしています…');
    expect(storybookEmptyMessage({ base: { state: 'ready' }, head: { state: 'ready' } } as never, ja)).toBe('このファイルのストーリーは見つかりませんでした');
    expect(storybookAbsentReasonText('no_file_at_revision', ja)).toBe('このコミットにはファイルがありません');
    expect(storybookAbsentReasonText('no_storybook_project', ja)).toBe(
      'このファイルを対象とするStorybookのプロジェクト（.storybook/main.*）がありません',
    );
    expect(headerMergeButton('merged', ja)).toMatchObject({ label: 'マージ済み', title: 'このPull Requestはマージ済みです' });
    expect(prPromoteHeading({ number: 12, title: 't', existing_session_id: null }, ja)).toBe('このブランチにPR #12が作られました');
    expect(classifyPromoteFailure('boom', ja)).toEqual({ kind: 'error', message: 'PRに切り替えられませんでした' });
    expect(finishedRunLabel({ status: 'done', comments: 3 }, ja)).toBe('提案3件');
  });
});

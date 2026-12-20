import { describe, expect, it } from 'vitest';

import type { DevelopStatusEntry } from '../api/types';
import { translator } from '../i18n';
import { effectiveRange, emptyText, sessionBusy, snapshotFailureText, snapshotRange, summaryText } from './developChanges';

const en = translator('en');
const ja = translator('ja');

// docs/design.md §69 「範囲」
describe('effectiveRange', () => {
  it('defaults to Unpushed with a pull request target and Branch without', () => {
    expect(effectiveRange(undefined, true)).toBe('unpushed');
    expect(effectiveRange(undefined, false)).toBe('branch');
  });

  it('keeps the reader\'s pick, but Unpushed without a pull request target is Branch', () => {
    expect(effectiveRange('branch', true)).toBe('branch');
    expect(effectiveRange('unpushed', true)).toBe('unpushed');
    expect(effectiveRange('unpushed', false)).toBe('branch');
    expect(effectiveRange('branch', false)).toBe('branch');
  });
});

// docs/design.md §103 「範囲 `Files`」
describe('Files range', () => {
  it('is kept as picked, with or without a pull request target', () => {
    expect(effectiveRange('files', true)).toBe('files');
    expect(effectiveRange('files', false)).toBe('files');
  });

  it('is not offered on the narrow screen: the default range shows, the pick is left', () => {
    expect(effectiveRange('files', true, false)).toBe('unpushed');
    expect(effectiveRange('files', false, false)).toBe('branch');
    expect(effectiveRange('branch', true, false)).toBe('branch');
  });

  it('takes its snapshot with Branch\'s range', () => {
    expect(snapshotRange('files')).toBe('branch');
    expect(snapshotRange('branch')).toBe('branch');
    expect(snapshotRange('unpushed')).toBe('unpushed');
  });
});

// docs/design.md §69 「帯」
describe('summaryText', () => {
  const branch = { range: 'branch' as const, commits_ahead: 3, uncommitted_files: 2, pr_number: null };

  it('says N commits and M uncommitted files ahead of the base branch for Branch', () => {
    expect(summaryText(branch, 'main', en)).toBe('3 commits and 2 uncommitted files ahead of main');
  });

  it('writes the 0 side too', () => {
    expect(summaryText({ ...branch, commits_ahead: 0 }, 'main', en)).toBe('0 commits and 2 uncommitted files ahead of main');
    expect(summaryText({ ...branch, uncommitted_files: 0 }, 'main', en)).toBe('3 commits and 0 uncommitted files ahead of main');
    expect(summaryText({ ...branch, commits_ahead: 0, uncommitted_files: 0 }, 'main', en)).toBe('0 commits and 0 uncommitted files ahead of main');
  });

  it('uses the singular for 1', () => {
    expect(summaryText({ ...branch, commits_ahead: 1, uncommitted_files: 1 }, 'main', en)).toBe('1 commit and 1 uncommitted file ahead of main');
  });

  it('says ahead of #<number> for Unpushed', () => {
    expect(summaryText({ range: 'unpushed', commits_ahead: 1, uncommitted_files: 0, pr_number: 1131 }, 'main', en)).toBe(
      '1 commit and 0 uncommitted files ahead of #1131',
    );
  });

  it('falls back to the base name when an Unpushed answer has no number', () => {
    expect(summaryText({ range: 'unpushed', commits_ahead: 1, uncommitted_files: 0, pr_number: null }, 'main', en)).toContain('ahead of main');
  });

  it('is worded in Japanese with no space around the English and the numbers', () => {
    expect(summaryText(branch, 'main', ja)).toBe('mainより3コミットと未コミットの2ファイル進んでいます');
    expect(summaryText({ ...branch, commits_ahead: 1, uncommitted_files: 1 }, 'main', ja)).toBe('mainより1コミットと未コミットの1ファイル進んでいます');
  });
});

describe('the empty and failure texts', () => {
  it('tells an empty Unpushed from an empty Branch', () => {
    expect(emptyText('branch', en)).toBe('No changes.');
    expect(emptyText('unpushed', en)).toBe('Everything is pushed.');
    expect(emptyText('unpushed', ja)).toBe('すべてpushされています。');
  });

  it('words the failures by the server\'s code', () => {
    expect(snapshotFailureText('worktree_missing', 'x', en)).toBe('The worktree was not found.');
    expect(snapshotFailureText('pr_head_missing', 'x', en)).toBe("The pull request's head is not in this clone. Fetch it and refresh.");
    expect(snapshotFailureText('unborn_head', 'x', en)).toBe('This branch has no commits yet.');
    expect(snapshotFailureText(undefined, 'boom', en)).toBe("Couldn't read the changes (boom)");
    expect(snapshotFailureText('worktree_missing', 'x', ja)).toBe('ワークツリーが見つかりません。');
  });
});

describe('sessionBusy', () => {
  const entry = (session_id: number, claude: DevelopStatusEntry['claude'], chat_id = 1): DevelopStatusEntry => ({ session_id, chat_id, title: '', claude, removing: false });

  it('is true when any chat of the session is busy', () => {
    expect(sessionBusy([entry(1, 'idle'), entry(1, 'busy', 2)], 1)).toBe(true);
  });

  it('is false for idle, permission, done and no process, and for another session\'s busy', () => {
    expect(sessionBusy([entry(1, 'idle'), entry(1, 'permission', 2), entry(1, 'done', 3), entry(1, null, 4)], 1)).toBe(false);
    expect(sessionBusy([entry(2, 'busy')], 1)).toBe(false);
    expect(sessionBusy(undefined, 1)).toBe(false);
    expect(sessionBusy([entry(1, 'busy')], null)).toBe(false);
  });
});

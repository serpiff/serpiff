import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import { deleteRepoConfirmMessage } from './deleteRepoConfirm';

const en = translator('en');
const repo = { owner: 'acme', name: 'alpha', path: '/repos/alpha' };

describe('deleteRepoConfirmMessage', () => {
  it('lists the session count and worktrees for several sessions', () => {
    expect(deleteRepoConfirmMessage(repo, 3, en)).toBe(
      'Delete repository acme/alpha?\n\nIts 3 sessions and their managed worktrees will be removed.\nThe local clone at /repos/alpha is not touched.',
    );
  });

  it('stays plural for one session', () => {
    expect(deleteRepoConfirmMessage(repo, 1, en)).toContain('Its 1 sessions and their managed worktrees will be removed.');
  });

  it('leaves out the sessions line for none', () => {
    expect(deleteRepoConfirmMessage(repo, 0, en)).toBe(
      'Delete repository acme/alpha?\n\nThe local clone at /repos/alpha is not touched.',
    );
  });

  it('adds the two Develop lines under the count and above the clone line', () => {
    expect(deleteRepoConfirmMessage(repo, 5, en, true)).toBe(
      'Delete repository acme/alpha?\n\nIts 5 sessions and their managed worktrees will be removed.\nThe folders and branches of its Develop worktrees are kept.\nRunning chats and terminals are stopped.\nThe local clone at /repos/alpha is not touched.',
    );
  });

  it('words the Develop lines in Japanese', () => {
    expect(deleteRepoConfirmMessage(repo, 5, translator('ja'), true)).toBe(
      'リポジトリacme/alphaを削除しますか？\n\n5件のセッションと、その管理ワークツリーも削除されます\nDevelopのワークツリーのフォルダとブランチはそのまま残ります\n動いているチャットとターミナルは止まります\n/repos/alphaにあるローカルのクローンはそのまま残ります',
    );
  });
});

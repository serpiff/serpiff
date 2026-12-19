import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import type { ConversationItem, LineThread, Thread } from '../api/types';
import {
  canSubmitConversationComment,
  conversationDeleteErrorMessage,
  conversationEntries,
  conversationThreadLabel,
  defaultConversationThreadFolded,
  conversationPostErrorMessage,
  conversationReviewStateLabel,
  conversationReviewStateTone,
  hasConversationItem,
  isConversationDialogVisible,
  isConversationPanelVisible,
  isConversationSubmitKeydown,
  isEmptyConversationBody,
} from './conversation';
import { translator } from '../i18n';
const en = translator('en');

function comment(id: string): ConversationItem {
  return {
    type: 'comment',
    id,
    author: { login: 'noi', avatar_url: '', bot: false },
    created_at: '2026-09-28T00:00:00Z',
    body: 'hi',
    body_rendered: { segments: [] },
    mine: true,
  };
}

describe('isConversationPanelVisible', () => {
  it('is visible for a pull_request session', () => {
    expect(isConversationPanelVisible({ type: 'pull_request', number: 1 })).toBe(true);
  });

  it('is hidden for a local_branch session', () => {
    expect(isConversationPanelVisible({ type: 'local_branch', name: 'main' })).toBe(false);
  });
});

describe('conversationReviewStateLabel', () => {
  it('labels every state as a short word/phrase', () => {
    expect(conversationReviewStateLabel('approved', en)).toBe('Approved');
    expect(conversationReviewStateLabel('changes_requested', en)).toBe('Changes requested');
    expect(conversationReviewStateLabel('commented', en)).toBe('Commented');
    expect(conversationReviewStateLabel('dismissed', en)).toBe('Dismissed');
  });
});

describe('conversationReviewStateTone', () => {
  it('is "ok" for approved', () => {
    expect(conversationReviewStateTone('approved')).toBe('ok');
  });

  it('is "removed" for changes_requested', () => {
    expect(conversationReviewStateTone('changes_requested')).toBe('removed');
  });

  it('is "default" for commented and dismissed', () => {
    expect(conversationReviewStateTone('commented')).toBe('default');
    expect(conversationReviewStateTone('dismissed')).toBe('default');
  });
});

describe('isEmptyConversationBody', () => {
  it('is empty for an actually empty string', () => {
    expect(isEmptyConversationBody('')).toBe(true);
  });

  it('is empty for whitespace-only text', () => {
    expect(isEmptyConversationBody('   \n\t  ')).toBe(true);
  });

  it('is not empty once there is real text', () => {
    expect(isEmptyConversationBody('hello')).toBe(false);
    expect(isEmptyConversationBody('  hello  ')).toBe(false);
  });
});

describe('canSubmitConversationComment', () => {
  it('is false for an empty or whitespace-only body', () => {
    expect(canSubmitConversationComment('', false)).toBe(false);
    expect(canSubmitConversationComment('   \n  ', false)).toBe(false);
  });

  it('is false while sending, even with real text', () => {
    expect(canSubmitConversationComment('hello', true)).toBe(false);
  });

  it('is true once there is real text and nothing is in flight', () => {
    expect(canSubmitConversationComment('hello', false)).toBe(true);
    expect(canSubmitConversationComment('  hello  ', false)).toBe(true);
  });
});

describe('isConversationSubmitKeydown', () => {
  it('is true for Ctrl+Enter or Cmd+Enter', () => {
    expect(isConversationSubmitKeydown({ key: 'Enter', ctrlKey: true, metaKey: false })).toBe(true);
    expect(isConversationSubmitKeydown({ key: 'Enter', ctrlKey: false, metaKey: true })).toBe(true);
  });

  it('is false for plain Enter or a non-Enter key with a modifier', () => {
    expect(isConversationSubmitKeydown({ key: 'Enter', ctrlKey: false, metaKey: false })).toBe(false);
    expect(isConversationSubmitKeydown({ key: 'a', ctrlKey: true, metaKey: false })).toBe(false);
  });

  it('is false while an IME is composing, even with the submit modifier', () => {
    expect(
      isConversationSubmitKeydown({ key: 'Enter', ctrlKey: true, metaKey: false, isComposing: true }),
    ).toBe(false);
    expect(
      isConversationSubmitKeydown({ key: 'Enter', ctrlKey: false, metaKey: true, isComposing: true }),
    ).toBe(false);
  });

  it('is false for the IME-only keyCode 229, even without isComposing', () => {
    expect(
      isConversationSubmitKeydown({ key: 'Enter', ctrlKey: true, metaKey: false, isComposing: false, keyCode: 229 }),
    ).toBe(false);
  });
});

describe('conversationPostErrorMessage', () => {
  it('uses "GitHub refused" verbatim only for a 422 from GitHub', () => {
    expect(conversationPostErrorMessage(new ApiError(422, 'Body cannot be blank'), en)).toBe(
      'GitHub refused the comment: Body cannot be blank',
    );
  });

  it('uses "Failed to post" for every other kind of failure', () => {
    expect(conversationPostErrorMessage(new ApiError(0, 'network error'), en)).toBe(
      'Failed to post the comment: network error',
    );
    expect(conversationPostErrorMessage(new ApiError(401, 'unauthorized'), en)).toBe(
      'Failed to post the comment: unauthorized',
    );
    expect(conversationPostErrorMessage(new ApiError(500, 'internal error'), en)).toBe(
      'Failed to post the comment: internal error',
    );
    expect(conversationPostErrorMessage(new Error('boom'), en)).toBe('Failed to post the comment: boom');
  });

  it('falls back to a generic message for a non-Error throw', () => {
    expect(conversationPostErrorMessage('not an error', en)).toBe('Failed to post the comment: submission failed');
  });
});

describe('isConversationDialogVisible', () => {
  it('is visible only when both open and a PR session', () => {
    expect(isConversationDialogVisible(true, true)).toBe(true);
  });

  it('is hidden while closed, even on a PR session', () => {
    expect(isConversationDialogVisible(false, true)).toBe(false);
  });

  it('is hidden once the session stops being a PR, even if still marked open', () => {
    expect(isConversationDialogVisible(true, false)).toBe(false);
  });

  it('is hidden while both are false', () => {
    expect(isConversationDialogVisible(false, false)).toBe(false);
  });
});

describe('hasConversationItem', () => {
  it('is false for an empty list', () => {
    expect(hasConversationItem([], 'IC_1')).toBe(false);
  });

  it('is false when the id is not among the items', () => {
    expect(hasConversationItem([comment('IC_1'), comment('IC_2')], 'IC_3')).toBe(false);
  });

  it('is true once the id is among the items', () => {
    expect(hasConversationItem([comment('IC_1'), comment('IC_2')], 'IC_2')).toBe(true);
  });
});

describe('conversationDeleteErrorMessage', () => {
  it('words a 422 as GitHub refusing the delete', () => {
    expect(conversationDeleteErrorMessage(new ApiError(422, 'nope'), en)).toBe('GitHub refused the delete: nope');
  });
  it('words anything else as a failure to delete', () => {
    expect(conversationDeleteErrorMessage(new ApiError(500, 'boom'), en)).toBe('Failed to delete the comment: boom');
    expect(conversationDeleteErrorMessage(new Error('offline'), en)).toBe('Failed to delete the comment: offline');
    expect(conversationDeleteErrorMessage('x', en)).toBe('Failed to delete the comment: request failed');
  });
});

// -- Issue #1019: reviews with the threads they started ---------------------------------------

function review(id: string, state: 'approved' | 'changes_requested' | 'commented' | 'dismissed', body: string): ConversationItem {
  return {
    type: 'review',
    id,
    state,
    author: { login: 'alice', avatar_url: '', bot: false },
    submitted_at: '2026-09-28T00:00:00Z',
    body,
    body_rendered: { segments: [] },
    mine: false,
  };
}

function thread(id: string, reviewIds: (string | null)[], over: Partial<LineThread> = {}): LineThread {
  return {
    id,
    path: 'src/foo.rs',
    subject: 'line',
    side: 'right',
    line: 42,
    start_line: null,
    original_line: 42,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: reviewIds.map((review_id, i) => ({
      id: `${id}-c${i}`,
      author: { login: 'alice', avatar_url: '', bot: false },
      created_at: '2026-09-28T00:00:00Z',
      body: 'x',
      body_rendered: { segments: [] },
      pending: false,
      published_at: '2026-09-28T00:00:00Z',
      review_id,
      url: 'https://github.com/o/r/pull/1#discussion_r1',
      mine: false,
    })),
    ...over,
  };
}

describe('conversationEntries', () => {
  it('attaches each thread to the review that sent its first comment, in the threads order', () => {
    const items = [review('R1', 'approved', ''), review('R2', 'changes_requested', 'fix')];
    const threads: Thread[] = [thread('T1', ['R2']), thread('T2', ['R1', 'R2']), thread('T3', ['R2', 'R2'])];
    const entries = conversationEntries(items, threads);
    expect(entries.map((e) => [e.item.id, e.threads.map((t) => t.id)])).toEqual([
      ['R1', ['T2']],
      ['R2', ['T1', 'T3']],
    ]);
  });

  it('shows a blank COMMENTED review only when it started a thread', () => {
    const items = [review('R1', 'commented', '  \n'), review('R2', 'commented', ''), review('R3', 'commented', 'hello')];
    // R2 only replied: its comment is the second of T1.
    const threads: Thread[] = [thread('T1', ['R3', 'R2']), thread('T2', ['R1'])];
    expect(conversationEntries(items, threads).map((e) => e.item.id)).toEqual(['R1', 'R3']);
  });

  it('hides blank COMMENTED reviews while threads are not loaded, and keeps the rest', () => {
    const items = [
      review('R1', 'commented', ''),
      review('R2', 'approved', ''),
      review('R3', 'changes_requested', ''),
      review('R4', 'dismissed', ''),
      review('R5', 'commented', 'body'),
      comment('C1'),
    ];
    const ids = ['R2', 'R3', 'R4', 'R5', 'C1'];
    expect(conversationEntries(items, undefined).map((e) => e.item.id)).toEqual(ids);
    expect(conversationEntries(items, null).map((e) => e.item.id)).toEqual(ids);
    expect(conversationEntries(items, []).map((e) => e.item.id)).toEqual(ids);
  });

  it('ignores a thread whose first comment has no review id', () => {
    const entries = conversationEntries([review('R1', 'approved', '')], [thread('T1', [null])]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.threads).toEqual([]);
  });
});

describe('conversationThreadLabel', () => {
  it('is path:line, with L for the base side, a range, and the path alone for a file thread', () => {
    expect(conversationThreadLabel(thread('T', ['R']))).toBe('src/foo.rs:42');
    expect(conversationThreadLabel(thread('T', ['R'], { side: 'left' }))).toBe('src/foo.rs:L42');
    expect(conversationThreadLabel(thread('T', ['R'], { start_line: 40 }))).toBe('src/foo.rs:40–42');
    expect(conversationThreadLabel(thread('T', ['R'], { line: null, original_line: 7 }))).toBe('src/foo.rs:7');
    // Outdated: the original line alone, without the range start.
    expect(conversationThreadLabel(thread('T', ['R'], { line: null, original_line: 7, start_line: 5 }))).toBe('src/foo.rs:7');
    const file: Thread = { ...thread('T', ['R']), subject: 'file', side: null, line: null, start_line: null, original_line: null };
    expect(conversationThreadLabel(file)).toBe('src/foo.rs');
  });
});

describe('defaultConversationThreadFolded', () => {
  it('folds a thread with a reply or a resolved one, opens a lone comment', () => {
    expect(defaultConversationThreadFolded(thread('T', ['R']))).toBe(false);
    expect(defaultConversationThreadFolded(thread('T', ['R', 'R']))).toBe(true);
    expect(defaultConversationThreadFolded(thread('T', ['R'], { resolved: true }))).toBe(true);
  });
});

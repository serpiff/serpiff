import { describe, expect, it } from 'vitest';

import type { MergeInfo } from '../api/types';
import { translator } from '../i18n';
import { detailsPrActions, pullRequestSessionState, prActionBlock, prActionDescription, prActionLabel, prActionTitle } from './prActions';

const t = translator('en');
const ja = translator('ja');

const info = {
  state: 'open',
  is_draft: false,
  can_update: true,
  can_close: true,
  can_reopen: true,
} as MergeInfo;

describe('detailsPrActions', () => {
  it('offers Convert to draft, then Close, for an open pull request, and for one not read yet', () => {
    expect(detailsPrActions('open')).toEqual(['draft', 'close']);
    expect(detailsPrActions(null)).toEqual(['draft', 'close']);
  });
  it('offers Ready for review, then Close, for a draft', () => {
    expect(detailsPrActions('draft')).toEqual(['ready', 'close']);
  });
  it('offers Reopen alone for a closed one, and nothing for a merged one', () => {
    expect(detailsPrActions('closed')).toEqual(['reopen']);
    expect(detailsPrActions('merged')).toEqual([]);
  });
});

describe('words', () => {
  it('names the rows (and the confirming buttons) and the question', () => {
    expect(prActionLabel('close', t)).toBe('Close pull request');
    expect(prActionLabel('reopen', t)).toBe('Reopen pull request');
    expect(prActionLabel('draft', t)).toBe('Convert to draft');
    expect(prActionLabel('ready', t)).toBe('Ready for review');
    expect(prActionTitle('draft', 179, t)).toBe('Convert #179 to draft?');
    expect(prActionTitle('close', 5, t)).toBe('Close #5?');
    expect(prActionDescription('draft', t).length).toBeGreaterThan(0);
  });
  it('words them in Japanese', () => {
    expect(prActionLabel('close', ja)).toBe('Pull Requestをクローズする');
    expect(prActionLabel('reopen', ja)).toBe('Pull Requestを再オープンする');
    expect(prActionTitle('draft', 179, ja)).toBe('#179を下書きに戻しますか？');
    expect(prActionLabel('ready', ja)).toBe('レビュー可能にする');
  });
});

describe('prActionBlock', () => {
  it('lets each action through with its permission', () => {
    expect(prActionBlock('close', info)).toBeNull();
    expect(prActionBlock('draft', info)).toBeNull();
    expect(prActionBlock('ready', { ...info, is_draft: true })).toBeNull();
    expect(prActionBlock('reopen', { ...info, state: 'closed' })).toBeNull();
  });
  it('blocks without the permission, with the reason of that action', () => {
    expect(prActionBlock('close', { ...info, can_close: false })).toBe('prAction.reason.noClose');
    expect(prActionBlock('reopen', { ...info, state: 'closed', can_reopen: false })).toBe('prAction.reason.noReopen');
    expect(prActionBlock('draft', { ...info, can_update: false })).toBe('prAction.reason.noUpdate');
    expect(prActionBlock('ready', { ...info, is_draft: true, can_update: false })).toBe('prAction.reason.noUpdate');
  });
  it('blocks when GitHub is no longer in the state the button was drawn for', () => {
    expect(prActionBlock('draft', { ...info, is_draft: true })).toBe('prAction.reason.changed');
    expect(prActionBlock('ready', info)).toBe('prAction.reason.changed');
    expect(prActionBlock('close', { ...info, state: 'merged' })).toBe('prAction.reason.changed');
    expect(prActionBlock('close', { ...info, state: 'closed' })).toBe('prAction.reason.changed');
    expect(prActionBlock('reopen', info)).toBe('prAction.reason.changed');
  });
});

describe('pullRequestSessionState', () => {
  it('is the pr_state, with an open draft told apart', () => {
    expect(pullRequestSessionState({ pr_state: 'open', pr_draft: false })).toBe('open');
    expect(pullRequestSessionState({ pr_state: 'open', pr_draft: true })).toBe('draft');
    expect(pullRequestSessionState({ pr_state: 'open', pr_draft: null })).toBe('open');
  });
  it('is null while not read, and a closed or merged draft keeps its state', () => {
    expect(pullRequestSessionState({ pr_state: null, pr_draft: null })).toBe(null);
    expect(pullRequestSessionState({ pr_state: 'closed', pr_draft: true })).toBe('closed');
    expect(pullRequestSessionState({ pr_state: 'merged', pr_draft: true })).toBe('merged');
  });
});

// A line draft started in a peek card (Issue #1572, docs/design.md §10 "カードの行へのコメント"): which card owns it,
// how it moves between the diff and the cards, and what happens to it when its card is no longer drawn.

import { beforeEach, describe, expect, it } from 'vitest';

import type { DeclRef } from './api/types';
import { peekCardId } from './lib/peekChain';
import type { PeekChain } from './lib/peekChain';
import { cardDraftOf, diffDraftOf, peekCardVisible, useAppStore } from './store';
import type { PeekCardRef } from './store';

const declOf = (key: string): DeclRef => ({
  path: 'lib.ts',
  key,
  name: key,
  kind: 'func',
  start_line: 1,
  end_line: 9,
  in_repo: true,
  in_diff: true,
  status: 'modified',
  viewed: false,
  changed_since_viewed: false,
  is_definition_site: true,
  name_span: null,
  resolved_line: 1,
  resolved_char: 0,
  narrowed: false,
  head_end_line: null,
});
const link = (key: string, from: number | null = null): PeekChain[number] => ({ decl: declOf(key), fromLocalIndex: from });

const HOST = 'host.ts';
const chain3: PeekChain = [link('a'), link('b', 1), link('c', 2)];
const ref = (chain: PeekChain, depth: number, originRow = 4): PeekCardRef => ({ hostPath: HOST, originRow, depth, cardId: peekCardId(chain, depth) });
const st = () => useAppStore.getState();
const draft = () => st().commentDraft;

function openPeeks(chain: PeekChain, version = 'v1', originRow = 4) {
  st().setPeeksForPath(HOST, version, () => new Map([[originRow, chain]]));
}
function startDraft(card: PeekCardRef | undefined, text = '') {
  st().openCommentDraft('lib.ts', 'right', 3, { card });
  if (text) st().setCommentDraftText(text);
}

beforeEach(() => {
  useAppStore.setState({ commentDraft: null, peeksByPath: new Map(), savedChanges: null, view: 'changes', cardTabs: {} });
});

describe('who sees the draft', () => {
  it('a card draft is not the diff\'s, only that card\'s', () => {
    openPeeks(chain3);
    const card = ref(chain3, 2);
    startDraft(card);
    expect(draft()?.card).toEqual(card);
    expect(diffDraftOf(draft())).toBeNull();
    expect(cardDraftOf(draft(), card)).toBe(draft());
    expect(cardDraftOf(draft(), ref(chain3, 1))).toBeNull();
    // Another chain's card of the same depth is another card.
    expect(cardDraftOf(draft(), ref([link('a'), link('b', 1), link('x', 2)], 2))).toBeNull();
  });

  it('a draft with no card is the diff\'s and no card\'s', () => {
    startDraft(undefined);
    expect(diffDraftOf(draft())).toBe(draft());
    expect(cardDraftOf(draft(), ref(chain3, 2))).toBeNull();
  });
});

describe('pressing "+" / Reply / Edit in another place', () => {
  const card = ref(chain3, 2);
  beforeEach(() => openPeeks(chain3));

  it('keeps a draft with text at another target and its card', () => {
    startDraft(card, 'typed');
    st().openCommentDraft('lib.ts', 'right', 8, {});
    expect(draft()).toMatchObject({ line: 3, text: 'typed', card });
    st().openCommentDraft('lib.ts', 'right', 8, { card: ref(chain3, 1) });
    expect(draft()).toMatchObject({ line: 3, text: 'typed', card });
  });

  it('replaces an empty draft', () => {
    startDraft(card);
    st().openCommentDraft('lib.ts', 'right', 8, {});
    expect(draft()).toMatchObject({ line: 8 });
    expect(draft()?.card).toBeUndefined();
  });

  it('moves the same target from the card to the diff, text kept, card gone', () => {
    startDraft(card, 'typed');
    st().openCommentDraft('lib.ts', 'right', 3, {});
    expect(draft()).toMatchObject({ line: 3, text: 'typed' });
    expect(draft()?.card).toBeUndefined();
    expect('card' in (draft() as object)).toBe(false);
  });

  it('moves the same target from the diff to a card, and from a card to another card', () => {
    startDraft(undefined, 'typed');
    st().openCommentDraft('lib.ts', 'right', 3, { card });
    expect(draft()).toMatchObject({ text: 'typed', card });
    const other = ref(chain3, 1);
    st().openCommentDraft('lib.ts', 'right', 3, { card: other });
    expect(draft()).toMatchObject({ text: 'typed', card: other });
  });

  it('moves a reply the same way, and bumps the nonce so the editor takes the focus where it arrives', () => {
    st().openReplyDraft('T1', 'lib.ts', 'right', 3, 'diff', card);
    st().setCommentDraftText('r');
    const before = draft()!.openedNonce;
    st().openReplyDraft('T1', 'lib.ts', 'right', 3, 'diff', undefined);
    expect(draft()?.card).toBeUndefined();
    expect(draft()!.openedNonce).toBeGreaterThan(before);
    expect(draft()).toMatchObject({ replyToThreadId: 'T1', text: 'r' });
  });

  it('refocus, the mode switch and a range change keep the card', () => {
    startDraft(card, 'typed');
    st().refocusCommentDraft();
    expect(draft()?.card).toEqual(card);
    st().setCommentDraftMode('question');
    expect(draft()?.card).toEqual(card);
    st().setCommentDraftRange({ start: 2, end: 3 });
    expect(draft()?.card).toEqual(card);
  });

  it('a Conversation reply is never a card\'s, and a kept card draft is not moved by it', () => {
    startDraft(card, 'typed');
    st().openReplyDraft('T9', 'lib.ts', 'right', 5, 'conversation');
    expect(draft()).toMatchObject({ text: 'typed', card });
  });

  it('the tab of the place follows a card draft like any new draft', () => {
    startDraft(card);
    expect(st().cardTabs['lib.ts\0right\x003']?.tab).toBe('comment');
  });
});

describe('a card that is no longer drawn', () => {
  const card = ref(chain3, 2);
  beforeEach(() => openPeeks(chain3));

  it('is visible while its chain is open at or below the first visible depth', () => {
    expect(peekCardVisible(st().peeksByPath, card)).toBe(true);
    expect(peekCardVisible(st().peeksByPath, ref(chain3, 0))).toBe(true);
  });

  it('closing the chain: text moves to the diff, empty closes', () => {
    startDraft(card, 'typed');
    st().setPeeksForPath(HOST, 'v1', () => new Map());
    expect(draft()).toMatchObject({ text: 'typed' });
    expect(draft()?.card).toBeUndefined();
    st().setPeeksForPath(HOST, 'v1', () => new Map([[4, chain3]]));
    st().closeCommentDraft();
    startDraft(card);
    st().setPeeksForPath(HOST, 'v1', () => new Map());
    expect(draft()).toBeNull();
  });

  it('closing just the card (the chain is shorter now)', () => {
    startDraft(card, 'typed');
    st().setPeeksForPath(HOST, 'v1', () => new Map([[4, chain3.slice(0, 2)]]));
    expect(draft()?.card).toBeUndefined();
    expect(draft()?.text).toBe('typed');
  });

  it('folded into a band (a longer chain pushes it out of the window)', () => {
    const long: PeekChain = [...chain3, link('d', 1), link('e', 2)];
    startDraft(ref(long, 1), 'typed');
    openPeeks(long);
    // Depth 1 is a band now: firstVisible = 5 - 3 = 2.
    expect(draft()?.card).toBeUndefined();
    expect(draft()?.text).toBe('typed');
  });

  it('a card at the first visible depth is still a card', () => {
    const long: PeekChain = [...chain3, link('d', 1)];
    startDraft(ref(long, 1), 'typed');
    openPeeks(long);
    expect(draft()?.card).toBeDefined();
  });

  it('an ancestor replaced by another declaration: the same declaration below is another card', () => {
    startDraft(card, 'typed');
    openPeeks([link('z'), link('b', 1), link('c', 2)]);
    expect(draft()?.card).toBeUndefined();
    expect(draft()?.text).toBe('typed');
  });

  it('a deeper card closing (or opening) leaves its ancestors\' drafts alone', () => {
    startDraft(ref(chain3, 1), 'typed');
    st().setPeeksForPath(HOST, 'v1', () => new Map([[4, chain3.slice(0, 2)]]));
    expect(draft()?.card).toBeDefined();
  });

  it('the host file\'s unmounting clears its chains', () => {
    startDraft(card, 'typed');
    st().clearPeeksForPath(HOST);
    expect(draft()?.card).toBeUndefined();
    expect(draft()?.text).toBe('typed');
  });

  it('the host\'s rows being replaced settles it with no write to the chains', () => {
    startDraft(card, 'typed');
    st().settleCardDraftForRows(HOST, 'v1');
    expect(draft()?.card).toBeDefined();
    st().settleCardDraftForRows('other.ts', 'v9');
    expect(draft()?.card).toBeDefined();
    st().settleCardDraftForRows(HOST, 'v2');
    expect(draft()?.card).toBeUndefined();
    expect(draft()?.text).toBe('typed');
  });

  it('the host\'s rows being replaced closes an empty draft', () => {
    startDraft(card);
    st().settleCardDraftForRows(HOST, 'v2');
    expect(draft()).toBeNull();
  });

  it('an edit counts as having text, though it is unchanged', () => {
    st().openCommentDraft('lib.ts', 'right', 3, { commentId: 'C1', text: '', card });
    st().setPeeksForPath(HOST, 'v1', () => new Map());
    expect(draft()).toMatchObject({ commentId: 'C1' });
    expect(draft()?.card).toBeUndefined();
  });

  it('a moved head only marks the draft: it stays in its card (the card reads the text again itself)', () => {
    startDraft(card, 'typed');
    st().markCommentDraftRefreshed();
    expect(draft()).toMatchObject({ text: 'typed', refreshedSinceOpened: true, card });
    st().closeCommentDraft();
    startDraft(card);
    st().markCommentDraftRefreshed();
    expect(draft()?.card).toEqual(card);
  });

  it('the parked draft of Changes is marked the same, card kept', () => {
    startDraft(card, 'typed');
    st().setView('commits');
    st().markCommentDraftRefreshed();
    st().setView('changes');
    expect(draft()).toMatchObject({ text: 'typed', refreshedSinceOpened: true, card });
  });

  it('the text a draft was started on is not part of its card\'s identity', () => {
    startDraft({ ...card, rowsSig: 'a' }, 'typed');
    expect(cardDraftOf(draft(), { ...card, rowsSig: 'b' })).toBe(draft());
  });

  it('a draft handed back is marked, takes its mode\'s tab, and the mark goes when it is pressed again', () => {
    startDraft(card, 'typed');
    st().setCommentDraftMode('question');
    useAppStore.setState({ cardTabs: {} });
    st().setPeeksForPath(HOST, 'v1', () => new Map());
    expect(draft()).toMatchObject({ releasedFromCard: true, text: 'typed' });
    expect(st().cardTabs['lib.ts\0right\x003']?.tab).toBe('question');
    st().openCommentDraft('lib.ts', 'right', 3, {});
    expect(draft()?.releasedFromCard).toBeUndefined();
    expect(draft()?.text).toBe('typed');
  });

  it('a reply or edit handed back takes Comments as the diff\'s own choice for its line (the card may have left Questions chosen)', () => {
    st().openReplyDraft('T1', 'lib.ts', 'right', 3, 'diff', card);
    st().setCommentDraftText('r');
    useAppStore.setState({ cardTabs: { 'lib.ts\0right\x003': { tab: 'question', seq: 99, place: 'a card' } } });
    st().setPeeksForPath(HOST, 'v1', () => new Map());
    expect(draft()).toMatchObject({ releasedFromCard: true, replyToThreadId: 'T1' });
    expect(st().cardTabs['lib.ts\0right\x003']).toMatchObject({ tab: 'comment' });
    expect(st().cardTabs['lib.ts\0right\x003']?.place).toBeUndefined();
  });

  it('moveCardDraft moves only the place: text, mode, range and the question it came from stay', () => {
    st().openCommentDraft('lib.ts', 'right', 3, { text: 'memo', startLine: 2, mode: 'comment', fromQuestionThreadId: 7 });
    st().moveCardDraft(card);
    expect(draft()).toMatchObject({ text: 'memo', startLine: 2, fromQuestionThreadId: 7, card });
    st().moveCardDraft(undefined);
    expect(draft()).toMatchObject({ text: 'memo', startLine: 2, fromQuestionThreadId: 7 });
    expect(draft()?.card).toBeUndefined();
  });

  it('releaseCardDraft names its card by place; another card\'s is left alone', () => {
    startDraft(card, 'typed');
    st().releaseCardDraft({ hostPath: HOST, originRow: 4, depth: 1 });
    expect(draft()?.card).toBeDefined();
    st().releaseCardDraft({ hostPath: HOST, originRow: 4, depth: 2 });
    expect(draft()?.card).toBeUndefined();
  });

  it('the moved draft keeps its nonce (no focus is taken)', () => {
    startDraft(card, 'typed');
    const nonce = draft()!.openedNonce;
    st().setPeeksForPath(HOST, 'v1', () => new Map());
    expect(draft()!.openedNonce).toBe(nonce);
  });

  it('a layout change that clears the chains settles it', () => {
    useAppStore.setState({ diffLayout: 'split', windowWidth: 1920 });
    startDraft(card, 'typed');
    st().setDiffLayout('unified');
    expect(st().peeksByPath.size).toBe(0);
    expect(draft()?.card).toBeUndefined();
    expect(draft()?.text).toBe('typed');
  });
});

describe('Commits and back', () => {
  it('the card and its chain are parked together and come back together', () => {
    const card = ref(chain3, 2);
    openPeeks(chain3);
    startDraft(card, 'typed');
    st().setView('commits');
    expect(draft()).toBeNull();
    st().setView('changes');
    expect(draft()).toMatchObject({ text: 'typed', card });
    expect(peekCardVisible(st().peeksByPath, card)).toBe(true);
  });
});

// docs/design.md §10 "範囲と Suggest change": a line selection made in a card is dropped with the card, never moved.
describe('a selection made in a card', () => {
  const card = ref(chain3, 2);
  const select = (c: PeekCardRef | undefined) => st().setLineSelection({ path: 'lib.ts', side: 'right', anchorLine: 2, endLine: 4, ...(c ? { card: c } : {}) });
  beforeEach(() => {
    useAppStore.setState({ lineSelection: null });
    openPeeks(chain3);
  });

  it('stays while its card is drawn', () => {
    select(card);
    openPeeks(chain3);
    expect(st().lineSelection).toMatchObject({ card });
  });
  it('is cleared when its chain closes, or the card is cut off, or pushed into a band', () => {
    select(card);
    st().setPeeksForPath(HOST, 'v1', () => new Map());
    expect(st().lineSelection).toBeNull();
    openPeeks(chain3);
    select(card);
    st().setPeeksForPath(HOST, 'v1', () => new Map([[4, chain3.slice(0, 2)]]));
    expect(st().lineSelection).toBeNull();
    const long: PeekChain = [...chain3, link('d', 1), link('e', 2)];
    openPeeks(chain3);
    select(ref(long, 1));
    openPeeks(long);
    expect(st().lineSelection).toBeNull();
  });
  it('is cleared when the host file\'s rows are replaced', () => {
    select(card);
    st().settleCardDraftForRows(HOST, 'v2');
    expect(st().lineSelection).toBeNull();
  });
  it('is cleared with the card by `releaseCardSelection`, but not another card\'s', () => {
    select(card);
    st().releaseCardSelection({ hostPath: HOST, originRow: 4, depth: 1 });
    expect(st().lineSelection).not.toBeNull();
    st().releaseCardSelection({ hostPath: HOST, originRow: 4, depth: 2 });
    expect(st().lineSelection).toBeNull();
  });
  it('the diff\'s own selection is not touched by cards coming and going', () => {
    select(undefined);
    st().setPeeksForPath(HOST, 'v1', () => new Map());
    expect(st().lineSelection).toMatchObject({ path: 'lib.ts' });
    st().settleCardDraftForRows(HOST, 'v2');
    expect(st().lineSelection).not.toBeNull();
  });
});

// A range made on the end line of a draft that is open in another place moves the draft there WITH the range (text kept).
describe('a range made where the draft is not', () => {
  const card = ref(chain3, 2);
  beforeEach(() => openPeeks(chain3));

  it('card -> diff: the open draft moves to the diff and takes the start line, text kept', () => {
    st().openCommentDraft('lib.ts', 'right', 5, { card });
    st().setCommentDraftText('typed');
    st().openCommentDraft('lib.ts', 'right', 5, { startLine: 3 });
    expect(draft()).toMatchObject({ line: 5, startLine: 3, text: 'typed' });
    expect(draft()?.card).toBeUndefined();
  });

  it('diff -> card: the same the other way', () => {
    st().openCommentDraft('lib.ts', 'right', 5, {});
    st().setCommentDraftText('typed');
    st().openCommentDraft('lib.ts', 'right', 5, { startLine: 3, card });
    expect(draft()).toMatchObject({ line: 5, startLine: 3, text: 'typed', card: { depth: 2 } });
  });

  it('a card -> another card as well, and a range replaces an older range', () => {
    st().openCommentDraft('lib.ts', 'right', 5, { startLine: 4, card: ref(chain3, 1) });
    st().setCommentDraftText('typed');
    st().openCommentDraft('lib.ts', 'right', 5, { startLine: 2, card });
    expect(draft()).toMatchObject({ line: 5, startLine: 2, text: 'typed', card: { depth: 2 } });
  });

  it('a plain "+" (no start line) in another place only moves the draft: its range stays', () => {
    st().openCommentDraft('lib.ts', 'right', 5, { startLine: 3, card });
    st().setCommentDraftText('typed');
    st().openCommentDraft('lib.ts', 'right', 5, {});
    expect(draft()).toMatchObject({ line: 5, startLine: 3, text: 'typed' });
    expect(draft()?.card).toBeUndefined();
  });

  it('in the same place nothing changes (the diff\'s own "+" with a start line keeps what it did)', () => {
    st().openCommentDraft('lib.ts', 'right', 5, {});
    st().setCommentDraftText('typed');
    st().openCommentDraft('lib.ts', 'right', 5, { startLine: 3 });
    expect(draft()).toMatchObject({ line: 5, startLine: null, text: 'typed' });
  });
});

// Pure rules of the Details panel's pull request rows (Issue #1167, docs/design.md §68 「draft ⇄ ready for review」,
// §16 「マージと close」): which of Close / Reopen / Convert to draft / Ready for review a state offers, the words of
// each one's confirmation, and why one cannot be pressed.

import type { BranchPrState, MergeInfo, PrState, SessionRecord } from '../api/types';
import type { T } from '../i18n';
import type { Key } from '../i18n/en';
import type { MergeVerb } from './mergeDialog';

export type PrAction = 'close' | 'reopen' | 'draft' | 'ready';

/** The pull request's state as the lists and the session say (`null`: not read yet, which
 * is as good as open). */
export type HeaderPrState = PrState | BranchPrState | null;

/**
 * The rows the Details panel offers for a state, top to bottom (above Lock conversation, as on GitHub: the draft switch,
 * then Close): open `Convert to draft`, `Close pull request`; draft `Ready for review`, `Close pull request`; closed
 * `Reopen pull request` alone (a closed one is no draft to switch); merged none.
 */
export function detailsPrActions(state: HeaderPrState): PrAction[] {
  switch (state) {
    case 'open':
    case null:
      return ['draft', 'close'];
    case 'draft':
      return ['ready', 'close'];
    case 'closed':
      return ['reopen'];
    case 'merged':
      return [];
  }
}

/** A `pull_request` session's state: its `pr_state`, with an open one that is a draft (`pr_draft`) told apart as `draft`
 * (a branch session's `branch_pr.state` already does). `null` while not read yet. */
export function pullRequestSessionState(session: Pick<SessionRecord, 'pr_state' | 'pr_draft'>): HeaderPrState {
  return session.pr_state === 'open' && session.pr_draft === true ? 'draft' : session.pr_state;
}

const TITLE: Record<PrAction, Key> = {
  close: 'prAction.title.close',
  reopen: 'prAction.title.reopen',
  draft: 'prAction.title.draft',
  ready: 'prAction.title.ready',
};
const DESC: Record<PrAction, Key> = {
  close: 'prAction.desc.close',
  reopen: 'prAction.desc.reopen',
  draft: 'prAction.desc.draft',
  ready: 'prAction.desc.ready',
};
const CONFIRM: Record<PrAction, Key> = {
  close: 'prAction.confirm.close',
  reopen: 'prAction.confirm.reopen',
  draft: 'prAction.confirm.draft',
  ready: 'prAction.confirm.ready',
};

/** The confirmation's heading, e.g. `Convert #179 to draft?`. */
export function prActionTitle(action: PrAction, prNumber: number, t: T): string {
  return t(TITLE[action], { n: prNumber });
}

export function prActionDescription(action: PrAction, t: T): string {
  return t(DESC[action]);
}

/** The words of the row and of the dialog's button that carries it out. */
export function prActionLabel(action: PrAction, t: T): string {
  return t(CONFIRM[action]);
}

/** The verb that words a failure (`mergeFailureKey`). */
export function prActionVerb(action: PrAction): MergeVerb {
  return action;
}

/** The state `GET merge` must show for the action to still make sense. */
function premise(action: PrAction): { state: PrState; draft: boolean | null } {
  switch (action) {
    case 'close':
      return { state: 'open', draft: null };
    case 'reopen':
      return { state: 'closed', draft: null };
    case 'draft':
      return { state: 'open', draft: false };
    case 'ready':
      return { state: 'open', draft: true };
  }
}

/**
 * Why the confirmation's button cannot be pressed (the dictionary key of the line shown), or `null` when it can:
 * the viewer lacks the permission (`can_close` / `can_reopen` / `can_update`), or what GitHub says now is not the
 * state the row was drawn for (it was closed meanwhile, or its draft switch was made outside).
 */
export function prActionBlock(action: PrAction, info: MergeInfo): Key | null {
  const want = premise(action);
  if (info.state !== want.state || (want.draft !== null && info.is_draft !== want.draft)) return 'prAction.reason.changed';
  switch (action) {
    case 'close':
      return info.can_close ? null : 'prAction.reason.noClose';
    case 'reopen':
      return info.can_reopen ? null : 'prAction.reason.noReopen';
    case 'draft':
    case 'ready':
      return info.can_update ? null : 'prAction.reason.noUpdate';
  }
}

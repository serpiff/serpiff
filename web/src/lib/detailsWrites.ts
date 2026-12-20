// Writes that go on in the background after a Details dialog has closed (Issue #1247, docs/design.md §1
// 「操作を止めない」, §54 「送ったら閉じる」). Three things live here, per session and in memory only (they survive
// switching to another session and back, and are never written to the react-query cache, so a poll cannot
// overwrite them and §54 「変更」's overlap rule is untouched):
//   - the changes being sent (`pending`), which the sections lay over their rows when they draw;
//   - the last failure of each section (`failures`), drawn as the line above the rows, with `Retry`;
//   - which sections are on screen (`visible`): a failure with no section to show it also gets a danger toast.
// `submitInBackground` is the one entry point. Layer 2 (Reviewers §43, Lock §56) adds its own `PendingChange`
// kinds and sections to the same pieces, and so do the pull request actions (Close, Reopen, Convert to draft, Ready
// for review: §68 「draft ⇄ ready for review」, section `prActions`).

import { createContext, useContext, useEffect } from 'react';
import { create } from 'zustand';

import type { DetailsAssignee, DetailsLabel, DetailsMilestone, DetailsProjectCandidate, LockReason, ProjectColor, ReviewerCandidate } from '../api/types';
import { ApiError } from '../api/client';
import { currentT } from '../i18n';
import type { T } from '../i18n';
import { useAppStore } from '../store';
import { detailsErrorText, isProjectScopeError, notAddedText } from './details';
import { mergeFailureKey } from './mergeDialog';
import { prActionVerb } from './prActions';
import type { PrAction } from './prActions';
import { reviewRequestErrorText } from './reviewers';

/** The sections that show a failure line (the key of `failures` and `visible`). */
export type WriteSection = 'reviewers' | 'assignees' | 'labels' | 'projects' | 'milestone' | 'lock' | 'prActions';

/** What is being sent: the data the dialog already had (a name, an avatar, a colour), so the row can be drawn at once. */
type PendingChange =
  | { kind: 'reviewers'; add: ReviewerCandidate[] }
  | { kind: 'lock'; reason: LockReason | null }
  | { kind: 'prAction'; action: PrAction }
  | { kind: 'assignees'; add: DetailsAssignee[] }
  | { kind: 'labels'; add: DetailsLabel[] }
  | { kind: 'projects'; add: DetailsProjectCandidate[] }
  | { kind: 'milestone'; value: DetailsMilestone }
  | { kind: 'status'; itemId: string; value: { option_id: string; name: string; color: ProjectColor } | null };

interface PendingWrite {
  id: number;
  change: PendingChange;
}

/** A section's last failure: a failed write (`Retry` sends it again, unless it is `null`), or what GitHub left out. */
export type SectionFailure =
  | { kind: 'error'; err: unknown; retry: (() => void) | null; /** The pull request action that failed (`prActions`: its failure is worded by the action). */ prAction?: PrAction }
  | { kind: 'notAdded'; logins: string[] };

const EMPTY: readonly PendingWrite[] = [];
const slot = (session: number, section: WriteSection) => `${session}:${section}`;

interface DetailsWritesState {
  pending: Record<number, readonly PendingWrite[]>;
  failures: Record<string, SectionFailure | undefined>;
  visible: Record<string, number | undefined>;
}

export const useDetailsWrites = create<DetailsWritesState>(() => ({ pending: {}, failures: {}, visible: {} }));

let nextId = 1;

function addPending(session: number, change: PendingChange): number {
  const id = nextId++;
  useDetailsWrites.setState((s) => ({ pending: { ...s.pending, [session]: [...(s.pending[session] ?? EMPTY), { id, change }] } }));
  return id;
}

function removePending(session: number, id: number): void {
  useDetailsWrites.setState((s) => {
    const rest = (s.pending[session] ?? EMPTY).filter((p) => p.id !== id);
    const { [session]: _gone, ...others } = s.pending;
    return { pending: rest.length > 0 ? { ...others, [session]: rest } : others };
  });
}

/** Forgets everything kept for a deleted session (its changes on their way, failures, and the order of its writes). */
export function forgetDetailsWrites(session: number): void {
  const mine = (key: string) => key.startsWith(`${session}:`);
  useDetailsWrites.setState((s) => {
    const { [session]: _gone, ...pending } = s.pending;
    const keep = <T,>(m: Record<string, T>) => Object.fromEntries(Object.entries(m).filter(([k]) => !mine(k)));
    return { pending, failures: keep(s.failures), visible: keep(s.visible) };
  });
  for (const k of [...chains.keys()]) if (mine(k)) chains.delete(k);
  for (const k of [...latest.keys()]) if (mine(k)) latest.delete(k);
  epochs.set(session, (epochs.get(session) ?? 0) + 1); // what is still on its way is not reported
}

export function setSectionFailure(session: number, section: WriteSection, failure: SectionFailure | undefined): void {
  useDetailsWrites.setState((s) => ({ failures: { ...s.failures, [slot(session, section)]: failure } }));
}

/** The changes being sent for `session` (a stable empty list when none). */
export function usePending(session: number): readonly PendingWrite[] {
  return useDetailsWrites((s) => s.pending[session] ?? EMPTY);
}

function useSectionFailure(session: number, section: WriteSection): SectionFailure | undefined {
  return useDetailsWrites((s) => s.failures[slot(session, section)]);
}

/** Registers a section as on screen; returns the function that takes it off again. */
function markVisible(session: number, section: WriteSection): () => void {
  const key = slot(session, section);
  useDetailsWrites.setState((s) => ({ visible: { ...s.visible, [key]: (s.visible[key] ?? 0) + 1 } }));
  return () => useDetailsWrites.setState((s) => ({ visible: { ...s.visible, [key]: Math.max(0, (s.visible[key] ?? 1) - 1) } }));
}

/** Whether the Details panel is the one the sidebar shows. The sidebar keeps the panels it is not showing mounted
 * (`display: none`), so a section there is not on screen: a failure then gets a toast (`useMarkVisible`). */
export const PanelShownContext = createContext(true);

/** What a section needs of the background writes: the changes on their way (the whole session's; the section picks its
 * own), its failure line, and the mark that it is on screen (a failure with no section on screen is a toast). */
export function useSectionWrites(session: number, section: WriteSection) {
  const pending = usePending(session);
  const failure = useSectionFailure(session, section);
  useMarkVisible(session, section, useContext(PanelShownContext));
  return { pending, failure };
}

/** Marks a section as on screen while the calling component is mounted and `shown` (a failure then shows as its
 * line, no toast). The sidebar keeps the panels it is not showing mounted (`display: none`), so mounted is not enough. */
function useMarkVisible(session: number, section: WriteSection, shown = true): void {
  useEffect(() => (shown ? markVisible(session, section) : undefined), [session, section, shown]);
}

/** The picks being sent, by kind, in the order they were sent (the sections lay them over their rows; the dialogs leave them out). */
export function pendingAssignees(pending: readonly PendingWrite[]): DetailsAssignee[] {
  return pending.flatMap((p) => (p.change.kind === 'assignees' ? p.change.add : []));
}
export function pendingLabels(pending: readonly PendingWrite[]): DetailsLabel[] {
  return pending.flatMap((p) => (p.change.kind === 'labels' ? p.change.add : []));
}
export function pendingProjects(pending: readonly PendingWrite[]): DetailsProjectCandidate[] {
  return pending.flatMap((p) => (p.change.kind === 'projects' ? p.change.add : []));
}
/** The milestone last chosen and still going out (`undefined`: none is). */
export function pendingMilestone(pending: readonly PendingWrite[]): DetailsMilestone | undefined {
  let found: DetailsMilestone | undefined;
  for (const p of pending) if (p.change.kind === 'milestone') found = p.change.value;
  return found;
}
/** The people and Teams being requested, in the order they were sent. */
export function pendingReviewers(pending: readonly PendingWrite[]): ReviewerCandidate[] {
  return pending.flatMap((p) => (p.change.kind === 'reviewers' ? p.change.add : []));
}
/** Whether a lock is on its way. */
export function pendingLock(pending: readonly PendingWrite[]): boolean {
  return pending.some((p) => p.change.kind === 'lock');
}
/** The pull request action being sent (`undefined`: none is). */
export function pendingPrAction(pending: readonly PendingWrite[]): PrAction | undefined {
  let found: PrAction | undefined;
  for (const p of pending) if (p.change.kind === 'prAction') found = p.change.action;
  return found;
}
/** Drops the `prActions` failure of `session` when its action is not among `offered` (the actions the state offers): the
 * section that would drop it itself is not mounted while it has no rows, and a stale failure must not come back later. */
export function dropStalePrActionFailure(session: number, offered: readonly PrAction[]): void {
  const failure = useDetailsWrites.getState().failures[slot(session, 'prActions')];
  if (failure?.kind === 'error' && failure.prAction !== undefined && !offered.includes(failure.prAction)) setSectionFailure(session, 'prActions', undefined);
}
/** The Status last chosen for the item and still going out (`undefined`: none is; `null`: cleared). */
export function pendingStatus(pending: readonly PendingWrite[], itemId: string): { value: Extract<PendingChange, { kind: 'status' }>['value'] } | undefined {
  let found: { value: Extract<PendingChange, { kind: 'status' }>['value'] } | undefined;
  for (const p of pending) if (p.change.kind === 'status' && p.change.itemId === itemId) found = { value: p.change.value };
  return found;
}

/** The words of a failure: the line's, and the toast's when the section is not on screen. Reviewers word a refused
 * request their own way (§43); every other section uses the Details wording (§54 「変更」). */
export function sectionFailureText(failure: SectionFailure, t: T, section: WriteSection): string {
  if (failure.kind === 'notAdded') return notAddedText(failure.logins, t);
  if (failure.prAction !== undefined) {
    const status = failure.err instanceof ApiError ? failure.err.status : null;
    const message = failure.err instanceof Error ? failure.err.message : String(failure.err);
    return t(mergeFailureKey(prActionVerb(failure.prAction), status), { message });
  }
  if (isProjectScopeError(failure.err)) return t('sidebar.details.scopeChange');
  return section === 'reviewers' ? reviewRequestErrorText(failure.err, t) : detailsErrorText(failure.err, t);
}

// Writes that replace one value (Milestone, one item's Status) go out one after the other, so the last one chosen
// is the one that stays. A chain per key; it is dropped when its last write is done.
const chains = new Map<string, Promise<unknown>>();
/** The newest write of each key (`<session>:<serialKey>`): an older write's failure is not shown once a newer one is out,
 * since sending the older one again (Retry) would put its value over the one chosen last. */
const latest = new Map<string, number>();
let nextGen = 1;
/** Bumped when a session is forgotten: the answer of a write that started before is dropped (no failure, no toast). */
const epochs = new Map<number, number>();
/**
 * Sends `fn` after the writes already waiting on `<session>:<key>`, for a write that is not a dialog's (the milestone's
 * `×`). It counts as the newest of the key like a dialog's: a failure of an older write is then dropped here (the caller
 * sees a success; the failure line of a newer one is the only one). An older failure that is already on screen goes when
 * a newer write starts (`submitInBackground`, a section's `run`), so nothing is left to clear when this one succeeds.
 */
export async function serialSend<R>(session: number, key: string, fn: () => Promise<R>): Promise<R | undefined> {
  const k = `${session}:${key}`;
  const gen = nextGen++;
  latest.set(k, gen);
  const epoch = epochs.get(session) ?? 0;
  try {
    return await serialized(k, fn);
  } catch (err) {
    if (latest.get(k) !== gen || (epochs.get(session) ?? 0) !== epoch) return undefined;
    throw err;
  }
}
function serialized<R>(key: string, fn: () => Promise<R>): Promise<R> {
  const run = (chains.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.catch(() => undefined);
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}

/** Starts over (stories, tests): nothing on its way, no failure, no section on screen, no write waiting its turn. */
export function resetDetailsWrites(): void {
  useDetailsWrites.setState({ pending: {}, failures: {}, visible: {} });
  chains.clear();
  latest.clear();
  epochs.clear();
}

interface Submit {
  session: number;
  section: WriteSection;
  change: PendingChange;
  /** Sends it; `notAdded` is the logins GitHub left out (assignees). */
  send: () => Promise<{ notAdded?: string[] } | void>;
  /** Resolves when the section's writes are all done and its list read again (`waitDetailsWritesIdle`). The row
   * stays until then, so it does not blink out between this answer and the list that holds it. */
  idle: () => Promise<void>;
  /** Single-value changes only: sent after the earlier ones with the same key have finished. */
  serialKey?: string;
}

/**
 * Shows `change` as being sent, sends it without waiting, and takes it off when it is done. A failure is kept for
 * the section's line (with `Retry`, which sends the same thing again) and, when the section is not on screen,
 * also raised as a danger toast. The earlier failure of the section goes when a new write starts.
 */
export function submitInBackground(s: Submit): void {
  setSectionFailure(s.session, s.section, undefined);
  const id = addPending(s.session, s.change);
  const key = s.serialKey === undefined ? undefined : `${s.session}:${s.serialKey}`;
  const gen = nextGen++;
  const epoch = epochs.get(s.session) ?? 0;
  if (key !== undefined) latest.set(key, gen);
  const run = key === undefined ? s.send() : serialized(key, s.send);
  void (async () => {
    let failure: SectionFailure | undefined;
    try {
      const result = await run;
      if (result && result.notAdded && result.notAdded.length > 0) failure = { kind: 'notAdded', logins: result.notAdded };
    } catch (err) {
      failure = {
        kind: 'error',
        err,
        retry: isProjectScopeError(err) ? null : () => submitInBackground(s),
        prAction: s.change.kind === 'prAction' ? s.change.action : undefined,
      };
    }
    await s.idle();
    if ((epochs.get(s.session) ?? 0) !== epoch) return; // the session was deleted meanwhile: nothing of it is shown
    removePending(s.session, id);
    const newest = key === undefined || latest.get(key) === gen;
    if (!failure) return;
    if (!newest) return; // a later choice is out: this failure would only offer to put the older value back
    setSectionFailure(s.session, s.section, failure);
    if (!useDetailsWrites.getState().visible[slot(s.session, s.section)]) {
      useAppStore.getState().pushToast(sectionFailureText(failure, currentT(), s.section), 'danger');
    }
  })();
}

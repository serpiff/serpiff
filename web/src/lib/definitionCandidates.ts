import type { DeclRef } from '../api/types';
import type { T } from '../i18n';
import type { LspTargetKind } from './peekOutcome';

/** What a Ctrl/Cmd+click's `definition` answer comes to once its `targets` are narrowed
 * (docs/design.md §10 「定義が複数あるとき」). */
export type DefinitionOutcome =
  /** The server returned no target at all: "No definition found". */
  | { kind: 'not-found' }
  /** Every target was already visible at the click (step 1): do nothing, silently. */
  | { kind: 'none' }
  /** What was left (after step 1) is all outside the repository (step 2): the "outside" toast. */
  | { kind: 'outside' }
  /** Exactly one candidate: carry on with the usual handling of a single target. */
  | { kind: 'one'; target: DeclRef }
  /** Two or more distinct declaration units, in the server's order: ask which one. */
  | { kind: 'many'; candidates: DeclRef[] };

/** What a candidate's card shows (step 3): two candidates with the same identity open the same
 * card. A candidate that is not `narrowed` shows its whole declaration unit (`path + key`); a
 * `narrowed` one (docs/design.md §12) shows only its own range (`path + start_line + end_line`),
 * so two narrowed candidates of one unit (Python's `def` on both sides of an `if` / `else`) stay
 * apart. Without a `key` (a location outside any unit), the resolved position itself. */
export function candidateIdentity(
  t: Pick<DeclRef, 'path' | 'key' | 'narrowed' | 'start_line' | 'end_line' | 'resolved_line' | 'resolved_char'>,
): string {
  if (t.key === null) return `${t.path}\0pos:${t.resolved_line}:${t.resolved_char}`;
  if (t.narrowed) return `${t.path}\0range:${t.start_line}:${t.end_line}`;
  return `${t.path}\0key:${t.key}`;
}

/**
 * Narrows a `definition` answer's `targets` (docs/design.md §10 「定義が複数あるとき」), in order:
 * (1) drop what is already visible at the click — `isVisible` is the caller's own test (the main
 * diff and the full-file pane: the clicked line is inside the target's declaration; a peek card:
 * the target resolved inside the card's window), (2) drop `in_repo: false`, (3) keep the first of
 * each card (`candidateIdentity`), and drop a `narrowed` candidate lying inside a non-narrowed one of
 * the same `path + key`, wherever that comes in the order (its card already shows it: a second
 * `def` of the same name written right after the first). Also drop a candidate (not itself extended)
 * starting inside an extended one of the same `path` (`head_end_line !== null`: a type's whole
 * declaration, docs/design.md §10 「型の宣言へのピーク」), whatever its `key` / `narrowed` (judged by
 * where it starts, not by fitting in the range: the last member's unit includes the blank lines after
 * the class's closing `}` and overruns the extended range, #1288) — that card
 * already holds it (tsc answers `new Counter()` with both `class:Counter` and its constructor) —
 * only for a definition (`dropInsideExtended`): the list of implementations tells how many there are,
 * so an implementation inside the extended type (an anonymous class, ...) stays.
 * The server's order is kept. The same for a jump gesture (Ctrl+Shift+click).
 */
export function resolveDefinitionCandidates(
  targets: readonly DeclRef[],
  isVisible: (t: DeclRef) => boolean,
  dropInsideExtended = true,
): DefinitionOutcome {
  if (targets.length === 0) return { kind: 'not-found' };
  const hidden = targets.filter((t) => !isVisible(t));
  if (hidden.length === 0) return { kind: 'none' };
  const inRepo = hidden.filter((t) => t.in_repo);
  if (inRepo.length === 0) return { kind: 'outside' };
  const seen = new Set<string>();
  const candidates: DeclRef[] = [];
  const wholeUnits = inRepo.filter((t) => t.key !== null && !t.narrowed);
  const insideWhole = (t: DeclRef) =>
    t.narrowed && t.key !== null && wholeUnits.some((w) => w.path === t.path && w.key === t.key && w.start_line <= t.start_line && t.end_line <= w.end_line);
  const extended = inRepo.filter((t) => t.head_end_line !== null);
  const insideExtended = (t: DeclRef) =>
    dropInsideExtended &&
    t.head_end_line === null && extended.some((e) => e.path === t.path && e.start_line <= t.start_line && t.start_line <= e.end_line);
  for (const t of inRepo) {
    if (insideWhole(t) || insideExtended(t)) continue;
    const id = candidateIdentity(t);
    if (seen.has(id)) continue;
    seen.add(id);
    candidates.push(t);
  }
  return candidates.length === 1 ? { kind: 'one', target: candidates[0] } : { kind: 'many', candidates };
}

/** The list's heading `N definitions` (docs/design.md §10 「定義が複数あるとき」). */
export function definitionsTitle(count: number, t: T): string {
  return t('diff.hover.definitions', { n: count });
}

/** The list's heading for an implementation click: `N implementations` (docs/design.md §10 「実装へのピークとジャンプ」). */
export function implementationsTitle(count: number, t: T): string {
  return t('diff.peek.implementations', { n: count });
}

/** The list's heading for the click's kind. */
export function pickerTitle(kind: LspTargetKind, count: number, t: T): string {
  return kind === 'implementation' ? implementationsTitle(count, t) : definitionsTitle(count, t);
}

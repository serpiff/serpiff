// The full-file pane (docs/design.md §36): what it shows, its history of places, its width, and
// how a Ctrl+Shift+click's target is resolved. Pure, so the store and the components share one
// definition and the branches have tests that don't mount anything.

import type { DeclRef, SourceUnavailable } from '../api/types';
import { langByExtension } from './langByExtension';

/** One place in a file: `line` is where the pane lands (near the top), `start`..`end` (1-based,
 * inclusive) the range it lights up — the target declaration's range, or the one line when the
 * target has no declaration. `nonce` makes opening the same place again land and flash again. */
export interface FullFileTarget {
  path: string;
  line: number;
  start: number;
  end: number;
  /** The version of the file the line numbers belong to: the Commits commit's sha, `null` for
   * the worktree (Changes). The pane closes when the current scope differs (§36). */
  scope: string | null;
  nonce: number;
}

/** The pane's places, oldest first, and which one is showing. Opening pushes (and drops any
 * forward entries); the ‹ › buttons of the pane's own history (layer 2) will move `index`. */
export interface FullFileHistory {
  entries: FullFileTarget[];
  index: number;
}

/** A target without its nonce (the store assigns it). */
export type FullFileOpen = Omit<FullFileTarget, 'nonce'>;

/** The place a definition target opens at: its name line (`resolved_line`, else `start_line`),
 * lighting up its whole declaration range. */
export function fullFileOpenOf(
  decl: Pick<DeclRef, 'path' | 'resolved_line' | 'start_line' | 'end_line'>,
  scope: string | null,
): FullFileOpen {
  const line = decl.resolved_line > 0 ? decl.resolved_line : decl.start_line;
  const start = decl.start_line > 0 ? decl.start_line : line;
  const end = decl.end_line >= start ? decl.end_line : start;
  return { path: decl.path, line, start, end, scope };
}

/** What Ctrl+Shift+click does with a definition target that is not the declaration already under
 * the pointer (§11): jump in the diff, say it is outside the repository, or open the full-file
 * pane. */
export function resolveJumpClick(target: Pick<DeclRef, 'in_repo' | 'in_diff' | 'key'>): 'jump' | 'outside' | 'full-file' {
  if (target.in_diff && target.key !== null) return 'jump';
  if (!target.in_repo) return 'outside';
  return 'full-file';
}

/** Opens `open` as the newest place. The place already showing (same path, line and scope) is
 * not pushed again: it only gets a fresh `nonce`, so it lands and lights up again. */
export function pushFullFile(history: FullFileHistory | null, open: FullFileOpen, nonce: number): FullFileHistory {
  const now = currentFullFile(history);
  if (history && now && now.path === open.path && now.line === open.line && now.scope === open.scope) {
    const entries = history.entries.slice();
    entries[history.index] = { ...open, nonce };
    return { entries, index: history.index };
  }
  const kept = history ? history.entries.slice(0, history.index + 1) : [];
  const entries = [...kept, { ...open, nonce }];
  return { entries, index: entries.length - 1 };
}

/** Moves `delta` (-1 back, +1 forward) along the history; the target gets a fresh `nonce`, so
 * it lands and lights up again. At either end (or while closed) the history is returned as is. */
export function stepFullFile(history: FullFileHistory | null, delta: -1 | 1, nonce: number): FullFileHistory | null {
  if (!history || !canStepFullFile(history, delta)) return history;
  const index = history.index + delta;
  const entries = history.entries.slice();
  entries[index] = { ...entries[index], nonce };
  return { entries, index };
}

export function canStepFullFile(history: FullFileHistory | null, delta: -1 | 1): boolean {
  if (!history) return false;
  const index = history.index + delta;
  return index >= 0 && index < history.entries.length;
}

/** Whether the pane's file is a different version from what the diff area shows now (§36): the
 * line numbers would belong to another file. `scope` is `useLspScope()`'s `available` / `commit`
 * — Changes has `commit: null`, Commits with no commit chosen is not `available`. */
export function isFullFileStale(
  target: Pick<FullFileTarget, 'scope'> | null,
  scope: { available: boolean; commit: string | null },
): boolean {
  return target !== null && (!scope.available || target.scope !== scope.commit);
}

/** What a click on an identifier inside the pane does with its definition `target` (§36): nothing
 * (the clicked line, `click.line` of `click.path`, is inside the target declaration — the same
 * rule as the diff's `declContains`, with the unit's own end `head_end_line ?? end_line`: the code
 * is already on screen), jump in the diff, say it is outside the
 * repository, or move the pane to it. `intent` is Ctrl+click (`peek`) or Ctrl+Shift+click
 * (`jump`). */
export function resolvePaneClick(
  target: Pick<DeclRef, 'path' | 'start_line' | 'end_line' | 'head_end_line' | 'in_repo' | 'in_diff' | 'key'>,
  intent: 'peek' | 'jump',
  click: { path: string; line: number },
): 'none' | 'jump' | 'outside' | 'push' {
  if (target.path === click.path && target.start_line <= click.line && click.line <= (target.head_end_line ?? target.end_line)) return 'none';
  if (intent === 'jump') {
    const r = resolveJumpClick(target);
    return r === 'full-file' ? 'push' : r;
  }
  return target.in_repo ? 'push' : 'outside';
}

/** The place showing now, `null` while the pane is closed. */
export function currentFullFile(history: FullFileHistory | null): FullFileTarget | null {
  return history ? (history.entries[history.index] ?? null) : null;
}

/** The file's lines: `text` split at `\n`, without the empty "line" after a final newline and
 * without the `\r` of CRLF. */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
}

/**
 * Whether a source read with this `unavailable` draws the file's text: all but `binary` / `too_large`. `unsupported` / `parse_error` only lack declarations,
 * and the text is there (docs/design.md §103 「行が変わったとき」). Used by the pane, the notes' list and the draft's reach.
 */
export function sourceDrawsText(unavailable: SourceUnavailable | null): boolean {
  return unavailable !== 'binary' && unavailable !== 'too_large';
}

/** The lines a source read draws as the file's text, `null` when it draws none (`sourceDrawsText`). */
export function sourceTextLines(source: { text: string; unavailable: SourceUnavailable | null }): string[] | null {
  return sourceDrawsText(source.unavailable) ? splitLines(source.text) : null;
}

/** The language to colour `path` as, `null` (plain text) when neither the file name, the
 * extension nor the file-name prefix is one we know (`langByExtension`).
 * There is no line cap (docs/design.md §36). */
export function highlightLang(path: string): string | null {
  return langByExtension(path);
}

/** The width in columns of the longest line (a tab counts to the next multiple of `tabSize`,
 * the CSS `tab-size`) — fixes the horizontal scroll width, since the rows are virtualized. */
export function longestLineColumns(lines: readonly string[], tabSize = 4): number {
  let max = 0;
  for (const line of lines) {
    let col = 0;
    for (let i = 0; i < line.length; i++) col += line[i] === '\t' ? tabSize - (col % tabSize) : 1;
    if (col > max) max = col;
  }
  return max;
}

/** The first line shown after landing: a few lines of context above `line`, but never above the
 * range's own first line, so the lit range's top is not cut. */
export function landingTopLine(target: Pick<FullFileTarget, 'line' | 'start'>, marginLines: number): number {
  return Math.max(1, Math.max(target.start, target.line - marginLines));
}

// -- width (§36 「置き場」) -------------------------------------------------------------

/** The pane's width as a share of the diff area (`.diffArea`), all sessions. */
export const DEFAULT_FULL_FILE_RATIO = 0.45;
export const MIN_FULL_FILE_RATIO = 0.15;
export const MAX_FULL_FILE_RATIO = 0.85;

/** Narrower than this and a line number plus a few characters is all the pane shows. */
export const MIN_FULL_FILE_PANE_PX = 280;

/** The diff keeps at least this much, however wide the pane is asked to be (Commits has four
 * columns, so the area itself can be narrow). */
export const MIN_FULL_FILE_DIFF_PX = 360;

/** Clamp-on-set-and-restore, like `clampCommitGraphWidth`. */
export function clampFullFileRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_FULL_FILE_RATIO;
  return Math.min(Math.max(ratio, MIN_FULL_FILE_RATIO), MAX_FULL_FILE_RATIO);
}

/** The pane's width in px for a saved `ratio` in an area `areaPx` wide. A narrow area cuts the
 * pane (never the diff below its minimum); the saved ratio itself is left alone, so widening the
 * window brings the saved width back. An area too narrow for both gives the pane its minimum. */
export function fullFilePaneWidth(ratio: number, areaPx: number): number {
  const wanted = clampFullFileRatio(ratio) * areaPx;
  const room = Math.max(MIN_FULL_FILE_PANE_PX, areaPx - MIN_FULL_FILE_DIFF_PX);
  return Math.round(Math.min(Math.max(wanted, MIN_FULL_FILE_PANE_PX), room));
}

/** The ratio that makes the pane `paneWidthPx` wide in an area `areaPx` wide (the resizer's
 * drag and ← →). `areaPx <= 0` (not measured yet) keeps the default. */
export function fullFileRatioFor(paneWidthPx: number, areaPx: number): number {
  if (areaPx <= 0) return DEFAULT_FULL_FILE_RATIO;
  const room = Math.max(MIN_FULL_FILE_PANE_PX, areaPx - MIN_FULL_FILE_DIFF_PX);
  const px = Math.min(Math.max(paneWidthPx, MIN_FULL_FILE_PANE_PX), room);
  return clampFullFileRatio(px / areaPx);
}

// Pure text for "Mark viewed by pattern" (Issue #773, docs/design.md §40), shared by the two
// dialogs, the header menu and the creation-time run. The matching itself is the server's.

import { ApiError } from '../api/client';
import type { ChangeKind } from '../api/types';
import type { T } from '../i18n';
import { errorMarkText } from './errorMark';
import type { ErrorMark } from './errorMark';

/** The patterns in `text`, one per line: blank lines and `#` comments dropped (like `.gitignore`),
 * the rest trimmed. */
export function patternLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

/** Whether `text` holds at least one pattern. */
export function hasPatterns(text: string): boolean {
  return patternLines(text).length > 0;
}

/** The confirmation's summary line: `Patterns: *_test.go, *.snap`. */
export function patternsSummary(text: string, t: T): string {
  const lines = patternLines(text);
  return t('viewedPatterns.summary', {
    patterns: lines.length > 0 ? lines.join(t('common.listSeparator')) : t('viewedPatterns.none'),
  });
}

/** The editor's live count: `Matches 3 files in this session` (a count is always plural, §7 「件数の文言」). */
export function matchesText(n: number, t: T): string {
  return t('viewedPatterns.matches', { n });
}

/** The confirmation's action button, `Apply` with the count in a badge: its accessible name
 * (`Apply 2`, as it reads) and its tooltip (`Mark 2 files viewed`). */
export function applyButtonLabel(n: number, t: T): string {
  return t('viewedPatterns.applyCount', { n });
}
export function applyButtonTitle(n: number, t: T): string {
  return t('viewedPatterns.applyTitle', { n });
}

/** The toast after a run without a confirmation: `Marked 2 files viewed by pattern`. */
export function markedToastText(n: number, t: T): string {
  return t('viewedPatterns.marked', { n });
}

/** The file tree's one-letter change mark. */
export function statusLetter(kind: ChangeKind): 'A' | 'M' | 'D' | 'R' {
  switch (kind.type) {
    case 'added':
      return 'A';
    case 'modified':
      return 'M';
    case 'deleted':
      return 'D';
    case 'renamed':
      return 'R';
  }
}

/** A file's text in the lists: the path, `from → path` for a rename (like the file header). */
export function fileLabel(path: string, kind: ChangeKind): string {
  return kind.type === 'renamed' ? `${kind.from} → ${path}` : path;
}

/** Whether `err` is the server refusing a pattern (400 `invalid_pattern`). */
export function isInvalidPattern(err: unknown): err is ApiError {
  return err instanceof ApiError && err.status === 400 && err.code === 'invalid_pattern';
}

/** The line to show for a refused pattern: `Line 3: <message>`, the message alone when the server
 * did not name a line (the server's message is not translated). */
export function invalidPatternMark(err: ApiError): ErrorMark {
  return err.line !== undefined ? { key: 'viewedPatterns.invalidLine', params: { line: err.line, message: err.message } } : { raw: err.message };
}

export function invalidPatternText(err: ApiError, t: T): string {
  return errorMarkText(t, invalidPatternMark(err));
}

/** Whether `err` is a 409 `head_moved` (nothing was written; §6 「見ていた head との照合」). */
export function isHeadMoved(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.code === 'head_moved';
}

/** The failure of a mark as a mark: a line in the confirmation (`'dialog'`) or a toast. A moved
 * branch says the list is to be checked (dialog) or the run repeated (toast: there is no list). */
export function markFailureMark(err: unknown, where: 'dialog' | 'toast'): ErrorMark {
  if (isHeadMoved(err)) return { key: where === 'dialog' ? 'viewedPatterns.headMovedDialog' : 'viewedPatterns.headMovedToast' };
  return { key: 'viewedPatterns.markFailed', params: { message: err instanceof Error ? err.message : String(err) } };
}

/** `markFailureMark` as text, for a toast. */
export function markFailureText(err: unknown, where: 'dialog' | 'toast', t: T): string {
  return errorMarkText(t, markFailureMark(err, where));
}

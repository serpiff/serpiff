// The PR-number lookup shared by `NewSessionForm` (the line under the PR field,
// which the existing-worktree matching reads) and `PullRequestPickerDialog`
// (the line under its input; docs/design.md §1 「ピッカーの開き方」).

import { useEffect, useState } from 'react';

import { ApiError } from '../../api/client';
import { usePullRequestPreview } from '../../api/queries';
import { useT } from '../../i18n';
import type { T } from '../../i18n';

/** Debounces `value`, settling `delayMs` after the last change — used so
 * a PR-number input doesn't fire a GitHub lookup on every keystroke. */
export function useDebouncedValue<T>(value: T, delayMs: number, initial?: T): T {
  const [debounced, setDebounced] = useState(initial ?? value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

/** Parses `raw` as a PR number — digits only, a leading `#` and surrounding
 * whitespace allowed — or `undefined` if it isn't a positive integer (an
 * empty/partial input while typing, most of the time). */
export function parsePrNumber(raw: string): number | undefined {
  const m = /^#?(\d+)$/.exec(raw.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** A friendly rendering of a failed PR-preview lookup: the server maps a
 * GitHub 404 (nonexistent PR number, by far the most common case) and a
 * 502 (upstream GitHub failure) to distinct, terse hints; anything else
 * (401 unauthenticated, a network error) falls back to the error's own
 * message. */
export function previewErrorMessage(error: unknown, prNumber: number | undefined, t: T): string {
  if (error instanceof ApiError) {
    if (error.status === 404) {
      return prNumber !== undefined ? t('newSession.lookup.notFound', { n: prNumber }) : t('newSession.lookup.notFoundPlain');
    }
    if (error.status === 502) return t('newSession.lookup.unreachable');
    return error.message;
  }
  return error instanceof Error ? error.message : t('newSession.lookup.failed');
}

/** Looks `raw` up as a PR number on `repoId` after a `delayMs` debounce
 * (`0`: at once, for a value that arrives in one piece), when `enabled`.
 * `waitForInitial`: the first value is debounced too, instead of looked up
 * on mount. */
export function usePrLookup(
  repoId: number | undefined,
  raw: string,
  enabled: boolean,
  delayMs = 400,
  waitForInitial = false,
) {
  const t = useT();
  const settled = useDebouncedValue(raw, delayMs, waitForInitial ? '' : undefined);
  const debounced = delayMs === 0 ? raw : settled;
  // `true` for the ~400ms window between a keystroke and the debounced
  // value catching up — used to show "Looking up PR…" instead of whatever
  // `preview` last resolved to (a stale success/error for a *different* PR
  // number, since `preview` itself still targets `debounced`, not `raw`).
  const isDebouncePending = raw !== debounced;
  const parsed = parsePrNumber(debounced);
  const show = enabled && parsed !== undefined && repoId !== undefined;
  const preview = usePullRequestPreview(show ? repoId : undefined, show ? parsed : undefined);
  let text: string | null = null;
  if (show) {
    text =
      isDebouncePending || preview.isLoading
        ? t('newSession.lookup.looking')
        : preview.isSuccess
          ? t('newSession.lookup.preview', { n: preview.data.number, title: preview.data.title, base: preview.data.base_ref })
          : preview.isError
            ? previewErrorMessage(preview.error, parsed, t)
            : null;
  } else if (
    enabled &&
    repoId !== undefined &&
    isDebouncePending &&
    parsePrNumber(raw) !== undefined
  ) {
    // Nothing is being looked up yet (the first value is still settling):
    // say so, like every keystroke after it does.
    text = t('newSession.lookup.looking');
  }
  return {
    isDebouncePending,
    parsed,
    show,
    preview,
    text,
    isErrorText: !isDebouncePending && preview.isError,
  };
}

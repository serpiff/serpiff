import { useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';

import { ApiError } from '../../api/client';
import { useBuildStorybook, useStorybookStatus, useTrustSessionForStorybook } from '../../api/queries';
import type { StorybookMissingInIndex, StorybookSide } from '../../api/types';
import {
  formatElapsedSeconds,
  storybookAbsentReasonText,
  storybookEmptyMessage,
  storybookNeedsTrust,
  storybookShouldAutoBuild,
  storybookSideStatusText,
} from '../../lib/storybook';
import { useT } from '../../i18n';
import type { T } from '../../i18n';
import { useElapsedSeconds } from '../../lib/useElapsedSeconds';
import { Chevron } from '../Chevron/Chevron';
import { StoryFrame } from './StoryFrame';
import { Button } from '../Button/Button';
import styles from './StorybookPanel.module.css';

interface Props {
  sessionId: number;
  path: string;
  /** `FileDiffSection`'s own `baseSha`/`sessionHeadSha` — used ONLY to key
   * the auto-build effect below (review "m1"), never sent to the server
   * directly (the POST/GET routes already key off the session's CURRENT
   * head/merge-base internally; this is purely a "have I already tried
   * this exact commit pair" memo on the client). */
  baseSha: string;
  headSha: string;
  /** Issue #604: the dock's close button. Trusting removes the pressed
   * button along with the whole notice, so focus moves here first. Optional
   * because `StorybookPanel.stories.tsx` renders the panel without a dock. */
  closeButtonRef?: RefObject<HTMLButtonElement | null>;
}

/**
 * The Storybook view (Issue #161, docs/design.md §21) — `FileDiffSection`
 * mounts this in place of the ordinary diff body while a story file's
 * `Stories` toggle is on (`store.ts`'s `storiesOn`). Turning the toggle on
 * is what first queues a build (the auto-build effect below fires the
 * moment it sees a trusted, `idle` side — which, the very first time this
 * mounts for a fresh file, is immediately), matching docs/design.md §21
 * "web": "オンで POST し".
 */
export function StorybookPanel({ sessionId, path, baseSha, headSha, closeButtonRef }: Props) {
  const t = useT();
  const buildMutation = useBuildStorybook(sessionId);
  const trustMutation = useTrustSessionForStorybook(sessionId);
  const statusQuery = useStorybookStatus(sessionId, path, true);
  const data = statusQuery.data;

  // Review "m1": fires `POST` whenever `storybookShouldAutoBuild` says a
  // trusted side is sitting `idle` — covers the original "toggle just
  // turned on" case (the first `GET` comes back `idle`/`idle`/`trusted`)
  // AND two cases the old one-shot "POST on mount" effect missed entirely:
  // a push moving the head (the head reconcile refetches this exact query
  // for the NEW commit pair and gets back `idle` again, but this component
  // never remounts — `FileDiffSection` keys on `file.path`, not on sha) and
  // trusting the session from somewhere else (the header's `Trust this PR`
  // chip, `lib/lspTrust.ts`'s `runLspTrust` — which now also invalidates
  // this query, review "m1"). `attemptedKeyRef` limits this to ONE attempt
  // per distinct (baseSha, headSha, path) — without it, a build that's
  // failed-but-not-yet-retried would sit at `failed` (not `idle`, so this
  // wouldn't loop anyway), but a slow `idle` GET response arriving more
  // than once for the same commit pair (a background refetch racing this
  // effect) must not re-POST every time it's seen.
  const attemptedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!data || !storybookShouldAutoBuild(data)) return;
    const key = `${baseSha}:${headSha}:${path}`;
    if (attemptedKeyRef.current === key) return;
    attemptedKeyRef.current = key;
    buildMutation.mutate(path);
    // `buildMutation` itself isn't a dependency (`mutate` is referentially
    // stable enough for this — TanStack Query) — including the whole
    // mutation object here would re-run this on every status change the
    // mutation itself causes, which `attemptedKeyRef` already guards
    // against anyway.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, baseSha, headSha, path]);

  // Issue #604: a failed trust hands focus back to `Trust this session`, but
  // only while focus is still on the close button we moved it to (the reader
  // may have gone elsewhere meanwhile). Same flow as `LspTrustNotice` (#278),
  // but keyed on the failed attempt (`submittedAt`) instead of remembering the
  // previous status in a ref: batched notifications can hide a false -> true
  // `isError` when a retry fails at once, and a change-only trigger doesn't
  // pull focus back on later re-renders once the reader returns to the close button.
  const trustButtonRef = useRef<HTMLButtonElement>(null);
  const failedTrustAttempt = trustMutation.isError ? trustMutation.submittedAt : null;
  useEffect(() => {
    if (failedTrustAttempt !== null && document.activeElement === closeButtonRef?.current) {
      trustButtonRef.current?.focus();
    }
  }, [failedTrustAttempt, closeButtonRef]);

  function retry() {
    buildMutation.mutate(path);
  }

  function trust() {
    // Issue #604: move focus to × first — `mutate` disables this button, and
    // success removes the whole notice, which would drop focus to <body>.
    closeButtonRef?.current?.focus();
    trustMutation.mutate();
  }

  // Issue #604: one `aria-live` row, always mounted in this same position —
  // a live region that is newly mounted by a branch swap is not announced.
  // Elapsed seconds are left out so it only changes when a state does. A
  // failure text and the sides' states also exist as visible elements, so
  // browse mode may read them twice; kept so the visible layout is unchanged.
  let liveText = '';
  let body: ReactNode;

  if (!data) {
    body = (
      <div className={styles.loading}>
        {statusQuery.isError ? t('diff.storybook.statusFailed') : t('diff.storybook.statusLoading')}
      </div>
    );
  } else if (storybookNeedsTrust(data)) {
    // Review "s7": `storybookNeedsTrust` checks "both sides absent" BEFORE
    // `!trusted` internally (its own doc) — a file whose covering project (if
    // any) never existed on either side never asks to be trusted, since
    // trusting it would let nothing run anyway.
    // Issue #604: the failed-trust paragraph below is not live; say it here.
    // Empty while a retry is pending, so each failure is a fresh announcement.
    if (trustMutation.isError) liveText = errorMessage(trustMutation.error);
    body = (
      <div className={styles.trustNotice}>
        <p className={styles.trustText}>{t('diff.storybook.trustText')}</p>
        <Button variant="primary" tone="warn" size="sm" ref={trustButtonRef} disabled={trustMutation.isPending} onClick={trust}>
          {t('diff.storybook.trustSession')}
        </Button>
        {trustMutation.isError && <p className={styles.trustError}>{errorMessage(trustMutation.error)}</p>}
      </div>
    );
  } else {
    // Review "s3": a build POST that failed for a reason OTHER than "this
    // session isn't trusted yet" (a 403 — practically the only 403 this route
    // ever returns, `routes::storybook`'s own doc) — that specific case isn't
    // an error to surface here at all, since `storybookNeedsTrust` above
    // already shows the Trust prompt whenever `data.trusted` is `false`,
    // regardless of what the POST's own response said.
    const buildError =
      buildMutation.isError && !(buildMutation.error instanceof ApiError && buildMutation.error.status === 403)
        ? errorMessage(buildMutation.error)
        : null;
    liveText = t('diff.storybook.live', {
      base: storybookSideStatusText(data.base.state, t),
      head: storybookSideStatusText(data.head.state, t),
    });
    body = (
      <>
        <div className={styles.sides}>
          <StorybookSideStatus label={t('diff.storybook.base')} side={data.base} onRetry={retry} retryDisabled={buildMutation.isPending} />
          <StorybookSideStatus label={t('diff.storybook.head')} side={data.head} onRetry={retry} retryDisabled={buildMutation.isPending} />
        </div>
        {buildError && <div className={styles.notice}>{t('diff.storybook.buildFailed', { message: buildError })}</div>}
        {data.missing_in_index && <div className={styles.notice}>{missingInIndexText(data.missing_in_index, t)}</div>}
        {data.stories.length === 0 ? (
          <div className={styles.empty}>{storybookEmptyMessage(data, t)}</div>
        ) : (
          <div className={styles.stories}>
            {data.stories.map((story) => (
              <StoryFrame key={story.id} story={story} base={data.base} head={data.head} />
            ))}
          </div>
        )}
      </>
    );
  }

  return (
    <div className={styles.panel}>
      <div className={styles.srOnly} aria-live="polite">
        {/* Keyed per failed attempt so an identical error text is a new node. */}
        <span key={failedTrustAttempt ?? 'none'}>{liveText}</span>
      </div>
      {body}
    </div>
  );
}

/** Same "unwrap an Error, else stringify" convention every other mutation
 * error display in this app uses (e.g. `LspTrustNotice.tsx`'s own popover). */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** docs/design.md §21 "対応づけ": a story file is in the diff and its
 * project built, but no `index.json` entry's `importPath` matched it (not
 * covered by `main.ts`'s own `stories` glob) — reported per side. */
function missingInIndexText(missing: StorybookMissingInIndex, t: T): string {
  if (missing.base && missing.head) return t('diff.storybook.notCoveredBoth');
  return t('diff.storybook.notCovered', { side: missing.base ? t('diff.storybook.sideBase') : t('diff.storybook.sideHead') });
}

/**
 * One side's (`Base`/`Head`) own build state — docs/design.md §21 "web":
 * "ビルド中は側ごとの状態と経過秒、失敗なら理由・ログの末尾（開閉）・Retry。
 * absent なら理由を 1 行".
 */
function StorybookSideStatus({
  label,
  side,
  onRetry,
  retryDisabled,
}: {
  label: string;
  side: StorybookSide;
  onRetry: () => void;
  /** Review "c5": `buildMutation.isPending` — disables Build/Retry while a
   * POST for this same file is already in flight (the auto-build effect,
   * or a previous click of this same button), rather than letting a click
   * fire an overlapping second one. */
  retryDisabled: boolean;
}) {
  const [logOpen, setLogOpen] = useState(false);
  const inProgress = side.state === 'queued' || side.state === 'building';
  const elapsed = useElapsedSeconds(inProgress);
  const t = useT();
  const stateClass =
    side.state === 'ready'
      ? styles.stateReady
      : side.state === 'failed'
        ? styles.stateFailed
        : side.state === 'absent'
          ? styles.stateAbsent
          : '';

  const absentReason = side.state === 'absent' ? storybookAbsentReasonText(side.reason, t) : null;

  return (
    <div className={styles.side}>
      <div className={styles.sideRow}>
        <span className={styles.sideLabel}>{label}</span>
        <span className={`${styles.sideState} ${stateClass}`}>{storybookSideStatusText(side.state, t)}</span>
        {inProgress && <span className={styles.elapsed}>{formatElapsedSeconds(elapsed, t)}</span>}
        {absentReason && <span className={styles.reason}>{absentReason}</span>}
        {/* Review "b1": `idle` gets the SAME manual escape hatch as
            `failed` — the auto-build effect (`storybookShouldAutoBuild`)
            fires at most once per (baseSha, headSha, path), so a side that's
            stuck `idle` because that one attempt's POST itself failed for a
            non-403 reason (`buildError` above), or because the server
            restarted mid-build (losing the in-memory Queued/Building/Failed
            state — `StorybookRegistry`'s own doc — and falling back to
            reading the disk cache, which has nothing for an unfinished
            build), or because shutdown cancelled a queued job back to idle,
            would otherwise sit at "Not started" forever with no way to
            retry short of toggling `Stories` off and back on. */}
        {(side.state === 'failed' || side.state === 'idle') && (
          <Button size="sm" className={styles.retryButton} onClick={onRetry} disabled={retryDisabled}>
            {side.state === 'failed' ? t('common.retry') : t('diff.storybook.build')}
          </Button>
        )}
        {side.state === 'failed' && side.log_tail && (
          <button
            type="button"
            className={styles.logToggle}
            onClick={() => setLogOpen((o) => !o)}
            aria-expanded={logOpen}
          >
            <Chevron open={logOpen} size={10} />
            {t('diff.storybook.log')}
          </button>
        )}
      </div>
      {side.state === 'failed' && logOpen && side.log_tail && <pre className={styles.log}>{side.log_tail}</pre>}
    </div>
  );
}

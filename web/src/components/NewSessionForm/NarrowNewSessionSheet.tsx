// The narrow screen's "open a PR" sheet (Issue #1447, docs/design.md §93): the repository, the PR (a URL or number), the PR's
// preview, and Open. The PR is not typed here: its field is a button that opens the search page (Issue #1455) — the PR picker's
// dialog, full screen — and what is chosen or entered there comes back as the field's value. A small part of its own —
// `NewSessionForm` is not narrowed (no branch, base ref or external worktree here).

import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';

import { ApiError } from '../../api/client';
import { keys, useCreateSession, useIsCreatingSession, usePullRequestPreview, useRepos } from '../../api/queries';
import { useT } from '../../i18n';
import { errorMarkText, errorOrKey } from '../../lib/errorMark';
import type { ErrorMark } from '../../lib/errorMark';
import { findRepoByOwnerName, parsePrInput } from '../../lib/prInput';
import { repoText } from '../../lib/repoLabels';
import { useHistoryLayer } from '../../lib/useHistoryLayer';
import { useRepoLabels } from '../../lib/useRepoLabels';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { Dialog } from '../Dialog/Dialog';
import { Select } from '../Field/Select';
import styles from './NarrowNewSessionSheet.module.css';
import { PickerField } from './PickerField';
import { previewErrorMessage } from './prLookup';
import { PullRequestPickerDialog } from './PullRequestPickerDialog';

interface Props {
  /** The session to open: just created, or the one a 409 named. The parent closes the sheet and selects it. */
  onOpened: (sessionId: number) => void;
  onClose: () => void;
  /** A PR URL to start with (`?pr=` from a notification, docs/design.md §97): looked up at once, like a paste. */
  initialInput?: string;
}

export function NarrowNewSessionSheet({ onOpened, onClose, initialInput }: Props) {
  const t = useT();
  const qc = useQueryClient();
  const reposQuery = useRepos();
  const repos = reposQuery.data;
  const repoLabels = useRepoLabels();
  const createSession = useCreateSession();
  const lastRepoId = useAppStore((s) => s.lastRepoId);
  const setLastRepoId = useAppStore((s) => s.setLastRepoId);
  // The field's value: a number or a PR URL, as the search page handed it over or `?pr=` gave it (so it is looked up at once, not after a rest).
  const [raw, setRaw] = useState(initialInput ?? '');
  // The search page, while open: the repository it searches (fixed at the tap) and what the input starts with.
  const [search, setSearch] = useState<{ repoId: number; initialQuery: string; selectAll: boolean } | null>(null);
  // An explicit choice from the select; wins over the last repository and the first one (like `NewSessionForm`).
  const [chosenRepoId, setChosenRepoId] = useState<number | undefined>(undefined);
  const [error, setError] = useState<ErrorMark | null>(null);
  const inputRef = useRef<HTMLButtonElement>(null);
  const busy = createSession.isPending;
  const otherBusy = useIsCreatingSession() && !busy;

  const input = parsePrInput(raw);
  const loaded = repos !== undefined;
  const list = repos ?? [];
  // A URL fixes the repository (and it may not be registered); a number takes the select's.
  const urlRepo = input.kind === 'url' ? findRepoByOwnerName(list, input.owner, input.name) : undefined;
  const selectedRepoId =
    chosenRepoId !== undefined && list.some((r) => r.id === chosenRepoId)
      ? chosenRepoId
      : lastRepoId !== null && list.some((r) => r.id === lastRepoId)
        ? lastRepoId
        : list[0]?.id;
  const repoId = input.kind === 'url' ? urlRepo?.id : input.kind === 'number' ? selectedRepoId : undefined;
  const number = input.kind === 'url' || input.kind === 'number' ? input.number : undefined;
  const preview = usePullRequestPreview(repoId, number);
  // The search page's repository: the one the sheet shows (a URL's, when it is registered; else the select's).
  const searchRepoId = urlRepo?.id ?? selectedRepoId;

  // The system's back closes the search page alone (and the page's own closings take its history entry back).
  useHistoryLayer(search !== null, () => setSearch(null));

  function openSearch(typed?: string) {
    if (searchRepoId === undefined) return;
    setSearch({ repoId: searchRepoId, initialQuery: typed ?? raw, selectAll: typed === undefined });
  }

  /** The search page hands over a value and closes. The repository it searched becomes the select's choice, so the number
   * keeps it (a URL's repository is no longer there to fix it). A URL fixes its own repository, so it leaves the choice alone. */
  function takeValue(value: string, repo: number | null) {
    setRaw(value);
    if (repo !== null) setChosenRepoId(repo);
    setError(null);
    setSearch(null);
  }
  const searchRepo = search !== null ? list.find((r) => r.id === search.repoId) : undefined;
  const canOpen = repoId !== undefined && number !== undefined && preview.isSuccess && !busy && !otherBusy;
  // Enter and a tap can both fire before `isPending` shows: one request at a time.
  const sending = useRef(false);

  async function handleOpen() {
    if (!canOpen || sending.current) return;
    sending.current = true;
    setError(null);
    try {
      const session = await createSession.mutateAsync({ repo_id: repoId, kind: { type: 'pull_request', number } });
      setLastRepoId(repoId);
      onOpened(session.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.existingSessionId !== undefined) {
        setLastRepoId(repoId);
        // The row that offered Create is stale (as the review-request dialog's is after a 409): refresh the lists that carry `session_id`.
        void qc.invalidateQueries({ queryKey: keys.sessions() });
        void qc.invalidateQueries({ queryKey: keys.reviewRequests() });
        onOpened(err.existingSessionId);
      } else {
        setError(errorOrKey(err, 'newSession.error.createFailed'));
      }
    } finally {
      sending.current = false;
    }
  }

  return (
    <>
      <Dialog title={t('narrow.pr.title')} className={styles.sheet} size="sm" busy={busy} initialFocus={inputRef} onClose={onClose}>
        <form
          className={styles.form}
          onSubmit={(e) => {
            e.preventDefault();
            void handleOpen();
          }}
        >
          {input.kind === 'url' ? (
            <div className={styles.field}>
              <span className={styles.label}>{t('newSession.repository')}</span>
              {urlRepo !== undefined ? (
                <span className={styles.fixedRepo}>{repoText(repoLabels, urlRepo)}</span>
              ) : (
                <>
                  <span className={styles.fixedRepo}>
                    {input.owner}/{input.name}
                  </span>
                  {/* Not before the repository list has arrived: every URL would read as unregistered. */}
                  {loaded && (
                    <span className={styles.error} role="alert">
                      {t('narrow.pr.unregistered')}
                    </span>
                  )}
                </>
              )}
            </div>
          ) : (
            <div className={styles.field}>
              <label className={styles.label} htmlFor="nns-repo">
                {t('newSession.repository')}
              </label>
              <Select
                id="nns-repo"
                className={styles.select}
                value={selectedRepoId !== undefined ? String(selectedRepoId) : ''}
                onChange={(e) => setChosenRepoId(Number(e.target.value))}
                disabled={list.length === 0}
              >
                {loaded && list.length === 0 && <option value="">{t('newSession.noRepos')}</option>}
                {list.map((r) => (
                  <option key={r.id} value={r.id}>
                    {repoText(repoLabels, r)}
                  </option>
                ))}
              </Select>
              {loaded && list.length === 0 && <span className={styles.hint}>{t('narrow.pr.noRepos')}</span>}
            </div>
          )}

          <div className={styles.field}>
            <span className={styles.label} id="nns-input-label">
              {t('narrow.pr.input')}
            </span>
            <PickerField
              id="nns-input"
              labelId="nns-input-label"
              value={raw}
              placeholder={t('narrow.pr.placeholder')}
              disabled={searchRepoId === undefined}
              buttonRef={inputRef}
              className={styles.pickerField}
              onOpen={openSearch}
            />
          </div>

          {repoId !== undefined && number !== undefined && (
            <div className={styles.preview} aria-live="polite">
              {preview.isSuccess ? (
                <>
                  <span className={styles.previewTitle}>
                    <span className={styles.previewNumber}>{t('common.prNumber', { n: preview.data.number })}</span> {preview.data.title}
                  </span>
                  <span className={styles.hint}>
                    {t('narrow.pr.branches', { head: preview.data.head_ref, base: preview.data.base_ref })}
                    {preview.data.cross_repository ? ` · ${t('narrow.pr.fork')}` : ''}
                  </span>
                </>
              ) : preview.isError ? (
                <span className={styles.error} role="alert">
                  {previewErrorMessage(preview.error, number, t)}
                </span>
              ) : (
                <span className={styles.hint}>{t('newSession.lookup.looking')}</span>
              )}
            </div>
          )}

          {error && (
            <div className={styles.error} role="alert">
              {errorMarkText(t, error)}
            </div>
          )}

          {otherBusy && <span className={styles.hint}>{t('newSession.otherBusy')}</span>}

          <Button type="submit" variant="primary" size="lg" className={styles.open} disabled={!canOpen} busy={busy}>
            {busy ? t('narrow.pr.opening') : t('narrow.pr.open')}
          </Button>
        </form>
      </Dialog>
      {search !== null && (
        <PullRequestPickerDialog
          repoId={search.repoId}
          initialQuery={search.initialQuery}
          selectAll={search.selectAll}
          narrow
          repoName={searchRepo !== undefined ? repoText(repoLabels, searchRepo) : undefined}
          rowsAreChoices
          onClose={() => setSearch(null)}
          onSubmit={(n) => takeValue(n === null ? '' : String(n), search.repoId)}
          onSubmitUrl={(url) => takeValue(url, null)}
          onOpenSession={() => {}}
        />
      )}
    </>
  );
}

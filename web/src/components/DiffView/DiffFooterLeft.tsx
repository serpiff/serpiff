import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';

import { useLspScope, useLspStatusWithWork } from '../../api/queries';
import type { LspLanguageStatus, SessionInfo } from '../../api/types';
import { langDisplayName } from '../../lib/callsTree';
import { lspStartingLabel, lspStartingText } from '../../lib/lspStartingText';
import { footerLspLanguages } from '../../lib/footerLsp';
import { lspProgressText } from '../../lib/lspProgressText';
import { noWorktreeReasonText } from '../../lib/lspUnavailableText';
import { branchLabel } from '../../lib/footerRef';
import { newerPolledAt, syncedLabel } from '../../lib/syncedAt';
import { useT } from '../../i18n';
import type { T } from '../../i18n';
import { useAppStore } from '../../store';
import { useCan } from '../../lib/useCan';
import { LspFilesPopover } from './LspFilesPopover';
import { WorkRing } from './WorkRing';
import styles from './DiffFooterLeft.module.css';

/** How often the relative time ("Synced 2m ago") is drawn again. */
export const SYNCED_TICK_MS = 30_000;

/** The head as the footer names it: a local_branch session's own branch name; a PR's `head_label` (the
 * branch name, or `owner:branch` for a fork's PR; the server stores it from GitHub), `#<number>` until a
 * PR session has been read from GitHub (an old session before its first poll). */
function headName(info: SessionInfo): string {
  if (info.kind.type === 'local_branch') return info.kind.name;
  return info.head_label ?? `#${info.kind.number}`;
}

/** `main…noi/foo a1b2c3d` (docs/design.md §38): the SHA is a button that copies the whole SHA. */
function RefAndSha({ info, sha }: { info: SessionInfo; sha: string }) {
  const pushToast = useAppStore((s) => s.pushToast);
  const t = useT();
  const base = branchLabel(info.base_ref);
  const head = headName(info);
  function copy() {
    navigator.clipboard.writeText(sha).then(
      () => pushToast(t('diff.footer.copied', { sha })),
      (err: unknown) =>
        pushToast(t('diff.footer.copyFailed', { message: err instanceof Error ? err.message : t('common.notAllowed') }), 'danger'),
    );
  }
  return (
    <span className={styles.ref}>
      <span className={styles.base} title={base}>
        {base}
      </span>
      <span className={styles.dots} aria-hidden="true">
        …
      </span>
      <span className={styles.head} title={head}>
        {head}
      </span>
      <button
        type="button"
        className={styles.sha}
        title={t('diff.footer.copySha', { sha })}
        aria-label={t('diff.footer.copyShaAria', { sha: sha.slice(0, 7) })}
        onClick={copy}
      >
        {sha.slice(0, 7)}
      </button>
    </span>
  );
}

export function Synced({ info }: { info: SessionInfo }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), SYNCED_TICK_MS);
    return () => clearInterval(id);
  }, []);
  const pushed = useAppStore((s) => s.polledAt[info.id]);
  const lang = useAppStore((s) => s.language);
  const t = useT();
  const label = syncedLabel({ auto_update: info.auto_update, polled_at: newerPolledAt(info.polled_at, pushed ?? null) }, now, t, lang);
  return (
    <span className={label.faint ? styles.faint : styles.synced} title={label.title ?? undefined}>
      {label.text}
    </span>
  );
}

function LockIcon() {
  return (
    <svg className={styles.lock} width="9" height="9" viewBox="0 0 16 16" aria-hidden="true">
      <path fill="currentColor" d="M4 7V5a4 4 0 1 1 8 0v2h1v8H3V7h1Zm2 0h4V5a2 2 0 1 0-4 0v2Z" />
    </svg>
  );
}

function stateTitle(name: string, l: LspLanguageStatus, t: T): string {
  const state = t(`diff.footer.lspState.${l.state}`);
  return l.reason ? t('diff.footer.lspStateReason', { name, state, reason: l.reason }) : t('diff.footer.lspState', { name, state });
}

/** What the server is doing, in words (§38 「作業の内容」): its progress while it starts (`starting`
 * without one) or loads once `ready`, else the files of call marks it resolves and holds back. `null`
 * when there is nothing to say. */
function workText(l: LspLanguageStatus, t: T): string | null {
  if (l.state !== 'starting' && l.state !== 'ready') return null;
  if (l.progress) return lspProgressText(l.progress, t);
  if (l.state === 'starting') return t('diff.footer.lspState.starting');
  const resolving = l.call_marks?.running.length ?? 0;
  const held = l.call_marks?.waiting.length ?? 0;
  const running =
    resolving === 0 ? null : resolving === 1 ? t('diff.footer.lspFiles.runningOne') : t('diff.footer.lspFiles.running', { n: resolving });
  const waiting = held === 0 ? null : t('diff.footer.lspFiles.waitingCount', { n: held });
  if (running !== null && waiting !== null) return t('diff.footer.lspFiles.both', { running, waiting });
  return running ?? waiting;
}

/** One language's button: its mark, name and work, and the list of its files above it. */
function LspServer({
  sessionId,
  id,
  language,
  diffPaneRef,
}: {
  sessionId: number;
  id: string;
  language: LspLanguageStatus;
  diffPaneRef: RefObject<HTMLElement | null> | undefined;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const name = langDisplayName(id);
  const work = workText(language, t);
  // `starting` without a progress already says so in the state.
  const says = work !== null && !(language.state === 'starting' && !language.progress);
  const title = says ? t('diff.footer.lspWork', { name, state: t(`diff.footer.lspState.${language.state}`), work }) : stateTitle(name, language, t);
  return (
    <>
      <button
        type="button"
        ref={anchorRef}
        className={`${styles.lsp} ${styles.lspButton}`}
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {work !== null ? (
          <WorkRing />
        ) : (
          <span
            className={`${styles.dot} ${language.state === 'ready' ? styles.dotReady : language.state === 'failed' ? styles.dotFailed : styles.dotOff}`}
            aria-hidden="true"
          />
        )}
        {language.state === 'untrusted' && <LockIcon />}
        {name}
        {work !== null && <span className={styles.work}>{work}</span>}
      </button>
      {open && (
        <LspFilesPopover
          sessionId={sessionId}
          id={id}
          name={name}
          language={language}
          anchorRef={anchorRef}
          diffPaneRef={diffPaneRef}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** Language servers (§38): a button per language, or one `Preparing worktree…` while a commit's
 * worktree is being checked out. The actions on a failed or untrusted one are in the `⚠ N` list. */
function LspServers({
  sessionId,
  commit,
  languages,
  preparing,
  diffPaneRef,
}: {
  sessionId: number;
  commit: string | null;
  languages: [string, LspLanguageStatus][];
  preparing: boolean;
  diffPaneRef: RefObject<HTMLElement | null> | undefined;
}) {
  const t = useT();
  if (preparing) {
    return (
      <span className={styles.lsp} title={lspStartingText(true, t)} role="img" aria-label={lspStartingLabel(true, t)}>
        <span className={styles.ring} aria-hidden="true" />
        {lspStartingText(true, t)}
      </span>
    );
  }
  return (
    <span className={styles.lspList} role="group" aria-label={t('diff.footer.lspServers')}>
      {languages.map(([id, l]) => (
        // Keyed by session and commit too: an open list closes with a switch.
        <LspServer key={`${sessionId}:${commit}:${id}`} sessionId={sessionId} id={id} language={l} diffPaneRef={diffPaneRef} />
      ))}
    </span>
  );
}

/** `No worktree` (§42) in the language servers' place: the Head scope has nothing to start a server in. */
function NoWorktree() {
  const text = noWorktreeReasonText(useT());
  return (
    <span className={styles.lsp} title={text} role="img" aria-label={text}>
      {text}
    </span>
  );
}

/** `Running setup script…` (docs/design.md §39「画面」) in the language servers' place while the repository's
 * setup script runs: the Head scope's servers do not start until it ends. A button: it opens the log. */
function SetupRunning({ onOpenSetupLog }: { onOpenSetupLog: (() => void) | undefined }) {
  const t = useT();
  const inner = (
    <>
      <span className={styles.ring} aria-hidden="true" />
      {lspStartingText('setup', t)}
    </>
  );
  if (!onOpenSetupLog) {
    return (
      <span className={styles.lsp} title={lspStartingText('setup', t)} role="img" aria-label={lspStartingLabel('setup', t)}>
        {inner}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`${styles.lsp} ${styles.lspButton}`}
      title={t('diff.footer.setupRunningShowLog')}
      aria-label={lspStartingLabel('setup', t)}
      aria-haspopup="dialog"
      onClick={onOpenSetupLog}
    >
      {inner}
    </button>
  );
}

/**
 * The footer's left (docs/design.md §38 「左: いま何を見ているか」): base…head and SHA, the sync time,
 * the language servers. A vertical line goes between the ones that are drawn, and only
 * there (the language servers are absent in some states). `filePaths` are the files
 * of the diff being shown (Changes', or the selected commit's): they decide which languages are listed.
 *
 * While the setup script runs (`info.setup.status === 'running'`, §39) the language servers' place
 * shows `Running setup script…` (a button that opens the log) instead, in the Head scope only: a selected
 * commit's servers do not wait for it (a commit's worktree being prepared, §28, is shown as before).
 */
export function DiffFooterLeft({
  sessionId,
  info,
  sha,
  filePaths,
  onOpenSetupLog,
  diffPaneRef,
}: {
  sessionId: number;
  info: SessionInfo;
  sha: string;
  filePaths: readonly string[];
  /** Opens the setup script's log dialog. */
  onOpenSetupLog?: () => void;
  /** Where focus goes when an open list of files goes away with it. */
  diffPaneRef?: RefObject<HTMLElement | null>;
}) {
  const lspStatus = useLspStatusWithWork(sessionId).data;
  const canLspStatus = useCan('lspStatus');
  const canWorktreePrepare = useCan('worktreePrepare');
  const canSetupLog = useCan('setupLog');
  // Only the Head scope waits for the setup script; a selected commit has a worktree of its own (§39).
  const { commit } = useLspScope();
  const headScope = commit === null;
  // `preparing`: a commit's worktree (§28), or this session's own slot being assigned (§42: the
  // session says so even when the language servers are off, and `lsp/status` says so for the Head).
  const preparing = (lspStatus?.enabled === true && lspStatus.preparing === true) || (headScope && info.worktree_status === 'preparing');
  // §42: no slot and no assignment running; the `⚠ N` list has `Prepare worktree`.
  const unassigned = headScope && !preparing && (info.worktree_status === 'unassigned' || (lspStatus?.enabled === true && lspStatus.worktree_unassigned === true));
  const languages = useMemo(() => footerLspLanguages(lspStatus, filePaths), [lspStatus, filePaths]);
  const items: ReactNode[] = [<RefAndSha key="ref" info={info} sha={sha} />, <Synced key="synced" info={info} />];
  // From outside the setup script's log cannot be opened (§94); the worktree's recovery, the setup script's running and the language servers are drawn (§96).
  if (preparing) {
    if (canLspStatus) items.push(<LspServers key="lsp" sessionId={sessionId} commit={commit} languages={languages} preparing diffPaneRef={diffPaneRef} />);
  } else if (unassigned) {
    if (canWorktreePrepare) items.push(<NoWorktree key="lsp" />);
  } else if (headScope && info.setup?.status === 'running') {
    // Without the log (over remote access, §94) the same words stand as plain text, not a button.
    items.push(<SetupRunning key="lsp" onOpenSetupLog={canSetupLog ? onOpenSetupLog : undefined} />);
  } else if (languages.length > 0 && canLspStatus) {
    items.push(<LspServers key="lsp" sessionId={sessionId} commit={commit} languages={languages} preparing={false} diffPaneRef={diffPaneRef} />);
  }
  return (
    <>
      {items.flatMap((item, i) =>
        i === 0 ? [item] : [<span key={`sep${i}`} className={styles.sep} data-footer-sep aria-hidden="true" />, item],
      )}
    </>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';

import { useTreeFiles } from '../../api/queries';
import { useT } from '../../i18n';
import { shownFilePath } from '../../lib/developFiles';
import { useDiffSource } from '../../lib/diffSource';
import type { FullFileTarget } from '../../lib/fullFile';
import { useAppStore } from '../../store';
import { coveredProps } from '../../lib/useCoveredFocusGuard';
import { FullFileView } from '../FullFilePane/FullFilePane';
import paneStyles from '../FullFilePane/FullFilePane.module.css';
import styles from './DevelopFilesView.module.css';

/**
 * The middle of the Develop screen while the range is `Files` (docs/design.md §103 「範囲 `Files`」): the file chosen in the rail's tree, in
 * full, with the full-file pane's text (§36: colours, line numbers, hover and peek) at the middle's width. The file and its scroll
 * offset are kept per worktree in the store (`developFiles`), so going to another range and back finds them again.
 */
/** `covered`: a pop-out covers this area (`data-covered`, §48). */
export function DevelopFilesView({ sessionId, covered = false }: { sessionId: number; covered?: boolean }) {
  const t = useT();
  const { snapshot } = useDiffSource();
  const treeQuery = useTreeFiles(sessionId, snapshot);
  const open = useAppStore((s) => s.developFiles[sessionId]?.path ?? null);
  const data = treeQuery.data;
  // A file the snapshot made again no longer has is not shown (its text would only say it is missing).
  const path = useMemo(() => shownFilePath(open, data), [open, data]);

  if (path === null) {
    return (
      <div className={styles.view} data-develop-files data-diff-scroll tabIndex={-1} {...coveredProps(covered)}>
        <p className={styles.message} role="status">
          {t('develop.files.select')}
        </p>
      </div>
    );
  }
  if (data?.submodules.includes(path)) {
    return (
      <div className={styles.view} data-develop-files data-diff-scroll tabIndex={-1} {...coveredProps(covered)}>
        <p className={styles.message} role="status">
          {t('develop.files.submodule')}
        </p>
      </div>
    );
  }
  // Keyed by the file: another file is a fresh text (landed at the top, its own scroll offset).
  return <FilesText key={`${sessionId}:${path}`} sessionId={sessionId} path={path} covered={covered} />;
}

function FilesText({ sessionId, path, covered }: { sessionId: number; path: string; covered: boolean }) {
  const setScroll = useAppStore((s) => s.setDevelopFilesScroll);
  // Where the text was left when the range was last here; read once, as the file opens.
  const [initial] = useState(() => {
    const kept = useAppStore.getState().developFiles[sessionId];
    return { scrollTop: kept?.scrollTop ?? 0, top: kept?.top };
  });
  // A jump to a line (a note's, §103): the text lands there and lights it, in place of going back to where it was.
  const jump = useAppStore((s) => s.developFiles[sessionId]?.jump);
  // The offset is noted as it scrolls and handed to the store once, when this goes away (the store is not written on every scroll).
  const latest = useRef<{ scrollTop: number; top?: { line: number; offset: number } }>(initial);
  useEffect(
    () => () => {
      setScroll(sessionId, path, latest.current.scrollTop, latest.current.top);
    },
    [setScroll, sessionId, path],
  );
  // The pane's target: the file from its first line. `start` / `end` of 0 light no line (nothing is looked for, so no landing film).
  const jumpLine = jump?.line;
  const jumpStart = jump?.start;
  const jumpNonce = jump?.nonce;
  const target = useMemo<FullFileTarget>(
    () =>
      jumpLine === undefined
        ? { path, line: 1, start: 0, end: 0, scope: null, nonce: 0 }
        : { path, line: jumpLine, start: jumpStart ?? jumpLine, end: jumpLine, scope: null, nonce: jumpNonce ?? 1 },
    [path, jumpLine, jumpStart, jumpNonce],
  );
  return (
    <div className={styles.view} data-develop-files {...coveredProps(covered)}>
      <div className={paneStyles.header}>
        <span className={paneStyles.headerPath} title={path}>
          {path}
        </span>
      </div>
      <FullFileView
        sessionId={sessionId}
        target={target}
        asDiff
        noteSurface="files"
        initialScrollTop={jump === undefined ? initial.scrollTop : undefined}
        initialTop={jump === undefined ? initial.top : undefined}
        onScrollTop={(scrollTop) => {
          latest.current = { ...latest.current, scrollTop };
        }}
        onTop={(top) => {
          latest.current = { ...latest.current, top };
        }}
      />
    </div>
  );
}

import { useVirtualizer } from '@tanstack/react-virtual';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';

import { useFiles, useTreeFiles } from '../../api/queries';
import { useT } from '../../i18n';
import { ancestorDirs, buildPathTree, diffMarks, lowerPaths, matchedPaths, pruneTree, visibleRows } from '../../lib/developFiles';
import { useDiffSource } from '../../lib/diffSource';
import { useAppStore } from '../../store';
import { Chevron } from '../Chevron/Chevron';
import { TextInput } from '../Field/TextInput';
import treeStyles from '../FileTree/FileTree.module.css';
import styles from './DevelopFilesTree.module.css';

/** A row's height in px (the diff's Files tree rows are about as tall). */
const ROW_HEIGHT = 24;

const MARK_CLASS = { A: treeStyles.badgeA, M: treeStyles.badgeM, D: treeStyles.badgeD, R: treeStyles.badgeR } as const;

/**
 * The `Files` range's file tree (docs/design.md §103 「範囲 `Files`」), the right rail's Files panel while the range is `Files`: every file
 * of the snapshot's tree, a path filter above it, and a mark (M / A / R, as the diff's Files tree has) on the files the `Branch` diff changes.
 * A click opens the file in the middle. Only the rows in view are drawn (a repository can have 100,000 files), and a directory shows
 * its children when it is opened — all of them are while the filter is on, so the matched files' parents are open.
 * Reads the snapshot from the diff source (`DiffSourceProvider`), which is the `Branch` one while the range is `Files`.
 */
export function DevelopFilesTree({ sessionId }: { sessionId: number }) {
  const t = useT();
  const { snapshot } = useDiffSource();
  const treeQuery = useTreeFiles(sessionId, snapshot);
  // The `Branch` diff's files give the marks: they are the same snapshot (`Files` is taken with `range: "branch"`).
  const filesQuery = useFiles(sessionId);
  const openPath = useAppStore((s) => s.developFiles[sessionId]?.path ?? null);
  const openFile = useAppStore((s) => s.setDevelopFilesPath);

  const [query, setQuery] = useState('');
  // The directories the reader opened; the one holding the file already open starts open.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(openPath === null ? [] : ancestorDirs(openPath)));
  // Another file opened from outside (a note's jump, §103) opens its parents too (adjusted while drawing, not in an effect).
  const [seenOpen, setSeenOpen] = useState(openPath);
  if (openPath !== seenOpen) {
    setSeenOpen(openPath);
    if (openPath !== null) setExpanded((prev) => new Set([...prev, ...ancestorDirs(openPath)]));
  }
  // The input answers first; the tree follows it.
  const deferredQuery = useDeferredValue(query);
  const filtering = deferredQuery.trim() !== '';

  const data = treeQuery.data;
  // The whole tree and the lower-case paths are made once per list; a keystroke only matches and prunes (no sort again).
  const fullTree = useMemo(() => buildPathTree(data?.paths ?? []), [data]);
  const lower = useMemo(() => lowerPaths(data?.paths ?? []), [data]);
  const tree = useMemo(() => pruneTree(fullTree, matchedPaths(data?.paths ?? [], lower, deferredQuery)), [fullTree, lower, data, deferredQuery]);
  const rows = useMemo(() => visibleRows(tree, expanded, filtering), [tree, expanded, filtering]);
  const marks = useMemo(() => diffMarks(filesQuery.data), [filesQuery.data]);

  const scrollRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 20,
  });

  // Coming to the tree (or back to the range) brings the open file's row into view, once its rows are there; another file opened later (a click here
  // is already in view, a note's jump is not) is brought into view as well, scrolling only as far as it takes.
  const centered = useRef<string | null>(null);
  useEffect(() => {
    if (openPath === null || centered.current === openPath || rows.length === 0) return;
    const index = rows.findIndex((r) => r.node.kind === 'file' && r.node.path === openPath);
    if (index < 0) return;
    const first = centered.current === null;
    centered.current = openPath;
    virtualizer.scrollToIndex(index, { align: first ? 'center' : 'auto' });
  }, [rows, openPath, virtualizer]);

  /** Opens a file; its parents stay open when the filter is cleared after (they were open only because of the filter). */
  function openHere(path: string) {
    setExpanded((prev) => new Set([...prev, ...ancestorDirs(path)]));
    openFile(sessionId, path);
  }

  function toggleDir(path: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  return (
    <div className={styles.root}>
      <div className={styles.filter}>
        <TextInput
          type="search"
          size="sm"
          className={styles.filterInput}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('develop.files.filter')}
          aria-label={t('develop.files.filter')}
          spellCheck={false}
          autoComplete="off"
        />
      </div>
      {data?.truncated === true && <p className={styles.notice}>{t('develop.files.truncated', { n: data.paths.length.toLocaleString('en-US') })}</p>}
      {treeQuery.isError && data === undefined && <p className={styles.messageError}>{t('common.filesLoadFailed', { message: treeQuery.error.message })}</p>}
      {/* No snapshot (the first is being taken, or taking it failed): the middle says which, with its Retry; this stays empty. */}
      {data === undefined && !treeQuery.isError && snapshot !== null && <p className={styles.message}>{t('common.loading')}</p>}
      {data !== undefined && rows.length === 0 && <p className={styles.message}>{filtering ? t('develop.files.noMatch') : t('develop.files.empty')}</p>}
      <div className={styles.list} ref={scrollRef}>
        <div className={styles.rows} style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((item) => {
            const { node, depth } = rows[item.index];
            const place = { transform: `translateY(${item.start}px)`, height: ROW_HEIGHT };
            if (node.kind === 'dir') {
              const open = filtering || expanded.has(node.path);
              return (
                <div key={`d:${node.path}`} className={styles.row} style={place}>
                  <button
                    type="button"
                    className={treeStyles.dirRow}
                    style={{ paddingLeft: 8 + depth * 14 }}
                    onClick={() => toggleDir(node.path)}
                    aria-expanded={open}
                    title={node.path}
                  >
                    <span className={treeStyles.disclosure}>
                      <Chevron open={open} size={12} />
                    </span>
                    <span className={treeStyles.dirName}>{node.name}</span>
                  </button>
                </div>
              );
            }
            const mark = marks.get(node.path);
            return (
              <div key={`f:${node.path}`} className={`${styles.row} ${treeStyles.fileRowWrap}`} style={{ ...place, paddingLeft: 8 + depth * 14 }}>
                <span className={treeStyles.fileToggle} />
                <button
                  type="button"
                  className={node.path === openPath ? `${treeStyles.fileRow} ${treeStyles.current}` : treeStyles.fileRow}
                  onClick={() => openHere(node.path)}
                  title={node.path}
                  aria-current={node.path === openPath ? 'true' : undefined}
                >
                  <span className={mark === undefined ? treeStyles.badge : `${treeStyles.badge} ${MARK_CLASS[mark]}`}>{mark ?? ''}</span>
                  <span className={treeStyles.fileName}>{node.name}</span>
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

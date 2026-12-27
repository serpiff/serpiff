// The list a footer language server's button opens (docs/design.md §38 「言語サーバー」の「一覧」, Issue
// #1691): the files whose call marks it is resolving, then those waiting; a row moves to its file.

import { useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';

import { useSetup } from '../../api/queries';
import type { LspLanguageStatus } from '../../api/types';
import { useT } from '../../i18n';
import { useJumpTo } from '../../lib/useJumpTo';
import { CloseButton } from '../IconButton/CloseButton';
import { ClockIcon } from '../Icons/ClockIcon';
import { Popover } from '../Popover/Popover';
import { WorkRing } from './WorkRing';
import styles from './LspFilesPopover.module.css';

export function LspFilesPopover({
  sessionId,
  id,
  name,
  language,
  anchorRef,
  diffPaneRef,
  onClose,
}: {
  sessionId: number;
  /** The language's id and display name. */
  id: string;
  name: string;
  language: LspLanguageStatus;
  anchorRef: RefObject<HTMLButtonElement | null>;
  diffPaneRef: RefObject<HTMLElement | null> | undefined;
  onClose: () => void;
}) {
  const t = useT();
  // Unknown where the dependency check is not asked (§94): the heading leaves it out.
  const server = useSetup().data?.languages[id]?.server;
  const { jumpTo } = useJumpTo(sessionId);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const starting = language.state === 'starting';
  const rows = [
    ...(language.call_marks?.running ?? []).map((f) => ({ path: f.path, running: true, label: `${f.done}/${f.total}` })),
    ...(language.call_marks?.waiting ?? []).map((path, i) => ({ path, running: false, label: t('diff.callMark.waiting', { position: i + 1 }) })),
  ];

  // Going away with focus inside (a row pressed, the language gone from the footer) would drop it to
  // `<body>`: the diff pane takes it, as with the notices' list.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps
      if (panel && panel.contains(document.activeElement)) diffPaneRef?.current?.focus();
    };
  }, [diffPaneRef]);
  // The focused row finished: the browser leaves focus on `<body>`, so Close takes it. Only for an
  // element gone from the DOM: a press on the heading or a margin also leaves `<body>`.
  const focused = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (focused.current === null || focused.current.isConnected) return;
    focused.current = null;
    const active = document.activeElement;
    if (active === null || active === document.body) closeRef.current?.focus();
  });

  return (
    <Popover
      anchorRef={anchorRef}
      bodyRef={bodyRef}
      ref={panelRef}
      role="dialog"
      aria-label={t('diff.footer.lspFiles.title', { name })}
      onClose={onClose}
      onFocus={(e) => {
        focused.current = e.target;
      }}
      onBlur={(e) => {
        // The focus moved out of the panel. A removed row blurs to nowhere and is kept.
        if (e.relatedTarget !== null && !e.currentTarget.contains(e.relatedTarget)) focused.current = null;
      }}
    >
      {(close) => (
        <>
          <div className={styles.header}>
            <span className={styles.heading}>
              <span className={styles.name}>{name}</span>
              {server !== undefined && <span className={styles.muted}>{server}</span>}
              <span className={styles.muted}>{t(`diff.footer.lspState.${language.state}`)}</span>
            </span>
            <CloseButton size={20} ref={closeRef} onClick={close} />
          </div>
          {language.reason && <div className={styles.reason}>{language.reason}</div>}
          <div className={styles.body} ref={bodyRef}>
            {rows.length === 0 && <div className={styles.empty}>{t('diff.footer.lspFiles.empty')}</div>}
            {rows.map((row) => {
              const slash = row.path.lastIndexOf('/') + 1;
              const label = starting ? t('diff.footer.lspFiles.preparing') : row.label;
              return (
                <button
                  key={row.path}
                  type="button"
                  className={styles.row}
                  data-lsp-file={row.path}
                  title={row.path}
                  onClick={() => {
                    onClose();
                    jumpTo(row.path, null);
                  }}
                >
                  {!starting && row.running ? <WorkRing /> : <ClockIcon size={11} className={styles.clock} />}
                  {/* The directory gives way first: the file's name stays readable. */}
                  <span className={styles.path}>
                    <span className={styles.dir}>{row.path.slice(0, slash)}</span>
                    <span className={styles.base}>{row.path.slice(slash)}</span>
                  </span>
                  <span className={styles.label}>{label}</span>
                </button>
              );
            })}
          </div>
        </>
      )}
    </Popover>
  );
}

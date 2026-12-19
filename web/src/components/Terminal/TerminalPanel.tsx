import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentType } from 'react';

import { ApiError, getTerminals, putTerminals } from '../../api/client';
import { keys, useSession } from '../../api/queries';
import { getToken } from '../../api/token';
import type { TerminalLayout, TerminalsInfo } from '../../api/types';
import { useT } from '../../i18n';
import { registerTerminalCommands } from '../../lib/terminalCommands';
import type { TerminalCommand } from '../../lib/terminalConnection';
import {
  activeTab,
  allShells,
  addTab,
  addTabBlock,
  anyBusy,
  closePane,
  closeTab,
  focusedShell,
  hasShell,
  moveFocus,
  newShellId,
  newTabId,
  nextTabNumber,
  randomSuffix,
  setActiveTab,
  setFocusedShell,
  setSizes,
  shellsOfTab,
  splitBlock,
  splitFocused,
  tabTitle,
  switchTab,
  tabNumber,
} from '../../lib/terminalLayout';
import { createLayoutSync, READY_WAIT_MS, waitAtMost } from '../../lib/terminalLayoutSync';
import { confirmAction } from '../../lib/tauri';
import {
  clampTerminalHeight,
  DEFAULT_TERMINAL_HEIGHT,
  MAX_TERMINAL_HEIGHT,
  MIN_TERMINAL_HEIGHT,
  shortenPathStart,
} from '../../lib/terminalPanelHeight';
import { useAppStore } from '../../store';
import { ChevronDownIcon } from '../Icons/ChevronDownIcon';
import { CloseButton } from '../IconButton/CloseButton';
import { IconButton } from '../IconButton/IconButton';
import { PlusIcon } from '../Icons/PlusIcon';
import { SplitIcon } from '../Icons/SplitIcon';
import { TerminalNotice } from './TerminalNotice';
import { TerminalPanes } from './TerminalPanes';
import type { PaneViewProps } from './TerminalPanes';
import { useTerminalScope } from './useTerminalScope';
import type { TerminalScope } from './useTerminalScope';
import styles from './TerminalPanel.module.css';

/** How far ArrowUp/ArrowDown resize the panel per keypress (the Storybook
 * dock's value). */
const KEYBOARD_STEP = 16;

/** Longest worktree path shown in the heading before its start is cut. */
const PATH_MAX_CHARS = 56;

// xterm (~346 KB minified) and its CSS are fetched the first time the panel
// opens (docs/design.md §27 "方式"): `TerminalView` is the only module that
// imports them. The promise is shared, and dropped on failure so a retry
// asks the network again.
let viewImport: Promise<ComponentType<PaneViewProps>> | null = null;
function loadTerminalView(): Promise<ComponentType<PaneViewProps>> {
  viewImport ??= import('./TerminalView').then((m) => m.TerminalView);
  return viewImport;
}

interface Props {
  sessionId: number;
  /** Whose open flag and height the panel follows (default: the Review mode's). */
  scope?: TerminalScope;
}

/**
 * The terminal panel (Issue #415, docs/design.md §27 "画面" and 「タブと分割」): the bottom
 * panel of `.main`, shells in the selected session's worktree, laid out as tabs of side-by-side
 * panes. Renders nothing while `store.ts`'s `terminalOpen` is false — and so loads no xterm,
 * opens no WebSocket, reads no layout. Below the Storybook dock (that one lives inside
 * `DiffView`, this one is its sibling). In the Develop mode (`scope="develop"`, docs/design.md §59
 * 「ターミナル」) it is the bottom panel of that screen's `.main` and follows `developTerminalOpen` /
 * `developTerminalHeight` instead.
 */
export function TerminalPanel({ sessionId, scope = 'review' }: Props) {
  const { open } = useTerminalScope(scope);
  // `key`: another session is another layout — fresh state and fresh xterms.
  return open ? <OpenTerminalPanel key={sessionId} sessionId={sessionId} scope={scope} /> : null;
}

/** The layout PUTs of panels that closed, per session: a panel that opens again reads the layout
 * only after the last one has landed. */
const closingFlushes = new Map<number, Promise<void>>();

function OpenTerminalPanel({ sessionId, scope = 'review' }: Props) {
  const t = useT();
  const qc = useQueryClient();
  const { setOpen, height, setHeight } = useTerminalScope(scope);
  const sessionQuery = useSession(sessionId);
  const info = sessionQuery.data;
  // The server refuses the WebSocket without a startup token (403
  // `token_required`), which a browser's `WebSocket` cannot read — so the
  // panel decides up front instead of connecting to learn nothing.
  const token = getToken();

  const missing = info?.worktree_status === 'missing';
  const gated = token === null || missing;

  // The layout (docs/design.md §27 「タブと分割」) lives in the query cache, which the panel itself
  // writes on every change (and PUTs, `sync`). It is read when the panel opens and dropped when it
  // closes (`gcTime: 0`), so the next opening asks the server again.
  const layoutKey = keys.terminals(sessionId);
  const [sync] = useState(() =>
    createLayoutSync(
      (l) => putTerminals(sessionId, l),
      (err) => {
        // Refused (409, 400) or lost: what is on screen may not be what the server has.
        console.error('terminal layout PUT failed; reading it again', err);
        void qc.invalidateQueries({ queryKey: layoutKey });
      },
    ),
  );
  // Counts the edits made here. A layout read from the server is put in the cache only if no edit
  // was made while the request was out (it would overwrite it with the state before the edit).
  const version = useRef(0);
  // Not after the panel closed: a layout written then would stay in the cache, and the next opening
  // (which reads it again only when nothing is cached) would show it.
  const mounted = useRef(true);
  const closing = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      closingFlushes.set(sessionId, sync.flush());
    };
  }, [sessionId, sync]);
  const [refused, setRefused] = useState(false);
  // The slot was given to another session (1011): the layout is back to its initial one, and the
  // new pane must not connect by itself (that would take a worktree back); it says why and waits
  // for a click (§27, §42).
  const [released, setReleased] = useState(false);
  // Whether the next focused pane to mount takes the keyboard: right after the panel opened and
  // after the user's own action. A remount from a layout read again does not (it would steal it).
  const grabFocus = useRef(true);
  const takeInitialFocus = useCallback(() => {
    const grab = grabFocus.current;
    grabFocus.current = false;
    return grab;
  }, []);

  const layoutQuery = useQuery({
    queryKey: layoutKey,
    queryFn: async () => {
      // After this panel's own PUTs (and the last panel's): the read must see them.
      let info: TerminalsInfo | undefined;
      for (let i = 0; i < 3; i += 1) {
        // (not for ever: a PUT that never returns must not keep the panel from opening)
        await waitAtMost(closingFlushes.get(sessionId) ?? Promise.resolve(), READY_WAIT_MS);
        await sync.flush();
        const v = version.current;
        info = await getTerminals(sessionId);
        if (version.current === v) return info;
      }
      // Edited all three times: what is in the cache now is newer than any answer.
      return qc.getQueryData<TerminalsInfo>(layoutKey) ?? info!;
    },
    // Not before the notices above are out of the way (no token / Missing worktree).
    enabled: !gated,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const layout = layoutQuery.data?.layout;

  // Shells this panel added whose PUT has not landed: their panes wait for it before they connect
  // (the server answers 404 to a shell it does not know). The other panes connect at once.
  const unsent = useRef(new Set<string>());
  const whenReady = useCallback(
    (shellId: string) => (unsent.current.has(shellId) ? waitAtMost(sync.flush(), READY_WAIT_MS) : Promise.resolve()),
    [sync],
  );

  /** Edits the layout in the cache and sends it. `debounce`: a change that moves no shell. */
  const apply = useCallback(
    (update: (l: TerminalLayout) => TerminalLayout, debounce = false, grab = false) => {
      const cur = qc.getQueryData<TerminalsInfo>(layoutKey);
      if (cur === undefined) return;
      const next = update(cur.layout);
      if (next === cur.layout) return;
      version.current += 1;
      if (grab) grabFocus.current = true;
      qc.setQueryData<TerminalsInfo>(layoutKey, { ...cur, layout: next });
      sync.commit(next, { debounce });
      const known = new Set(allShells(cur.layout));
      const added = allShells(next).filter((id) => !known.has(id));
      if (added.length > 0) {
        added.forEach((id) => unsent.current.add(id));
        void sync.flush().then(() => added.forEach((id) => unsent.current.delete(id)));
      }
    },
    [qc, layoutKey, sync],
  );

  // The highest tab number handed out here: a closed tab's number is not given again (until a reload).
  const handedOut = useRef(0);
  // What a shell is typed first (once, when its pane has connected): shell id -> text.
  const firstInputs = useRef(new Map<string, string>());
  const firstInput = useMemo(
    () => ({
      peek: (shellId: string) => firstInputs.current.get(shellId) ?? null,
      consume: (shellId: string) => void firstInputs.current.delete(shellId),
    }),
    [],
  );
  /** Adds a tab; whether it did (not at the shell limit). A request with an `input` that cannot be
   * served says why in a toast, so it is not dropped silently (§47). */
  const newTab = useCallback(
    (input?: string): boolean => {
      const cur = qc.getQueryData<TerminalsInfo>(layoutKey);
      // The layout is not here yet: ask again as a pending tab, which waits for it.
      if (input !== undefined && cur === undefined) {
        useAppStore.getState().setTerminalNewTabPending(sessionId, input);
        return true;
      }
      const block = cur === undefined ? null : addTabBlock(cur.layout);
      if (block !== null) {
        if (input !== undefined) {
          useAppStore.getState().pushToast(t(`terminal.${block}`), 'danger');
          useAppStore.getState().noteFirstInputDropped();
        }
        return false;
      }
      const shellId = newShellId(randomSuffix());
      apply(
        (l) => {
          const n = nextTabNumber(l, handedOut.current);
          const next = addTab(l, newTabId(n, randomSuffix()), shellId);
          if (next !== l) {
            handedOut.current = n;
            if (input !== undefined) firstInputs.current.set(shellId, input);
          }
          return next;
        },
        false,
        true,
      );
      return true;
    },
    [apply, qc, layoutKey, sessionId, t],
  );
  const split = useCallback(() => apply((l) => splitFocused(l, newShellId(randomSuffix())), false, true), [apply]);

  useEffect(
    () =>
      registerTerminalCommands((command: TerminalCommand, options) => {
        // A request for another session's panel is not ours (the caller opens it instead).
        if (options !== undefined && options.sessionId !== sessionId) return false;
        switch (command) {
          case 'new-tab':
            newTab(options?.input);
            return true;
          case 'split':
            return split();
          case 'focus-prev':
            return apply((l) => moveFocus(l, -1), true);
          case 'focus-next':
            return apply((l) => moveFocus(l, 1), true);
          case 'tab-prev':
            return apply((l) => switchTab(l, -1), true, true);
          case 'tab-next':
            return apply((l) => switchTab(l, 1), true, true);
        }
      }),
    [apply, newTab, split, sessionId],
  );

  // A first input whose shell left the layout (closed, or another window's change) is dropped.
  // Only a shell that an earlier layout had and this one does not: one that was just added (its input
  // is set before any layout has it) is kept, whatever order the effects run in.
  const knownShells = useRef(new Set<string>());
  useEffect(() => {
    if (layout === undefined) return;
    const present = new Set(allShells(layout));
    for (const id of knownShells.current) if (!present.has(id)) firstInputs.current.delete(id);
    knownShells.current = present;
  }, [layout]);
  // `Ctrl+Shift+\`` while the panel was closed: it opened, and now the layout is here, the tab. Not
  // when the layout is the untouched initial one (no shell started yet): that opening is already
  // the first tab, like VS Code's first terminal.
  const newTabPending = useAppStore((s) => s.terminalNewTabPending);
  const loaded = layoutQuery.data;
  useEffect(() => {
    if (newTabPending === null) return;
    // Another session's request (a stray one) is not ours to serve.
    if (newTabPending !== sessionId || gated || layoutQuery.isError) {
      // Dropped: a request with an input says why (§47).
      const { terminalNewTabInput, pushToast, setTerminalNewTabPending, noteFirstInputDropped } = useAppStore.getState();
      setTerminalNewTabPending(null);
      if (terminalNewTabInput !== null) {
        const reason = missing ? 'terminal.worktreeMissing' : layoutQuery.isError ? 'terminal.layoutFailed' : 'terminal.firstInputDropped';
        pushToast(t(reason), 'danger');
        noteFirstInputDropped();
      }
      return;
    }
    if (loaded === undefined) return;
    const input = useAppStore.getState().terminalNewTabInput ?? undefined;
    useAppStore.getState().setTerminalNewTabPending(null);
    if (allShells(loaded.layout).every((id) => (loaded.shells[id]?.state ?? 'none') === 'none')) {
      // That opening is the first tab already: its shell takes the input (§47).
      const tab = activeTab(loaded.layout);
      const first = tab === undefined ? allShells(loaded.layout)[0] : focusedShell(loaded.layout, tab);
      if (input !== undefined && first !== undefined) firstInputs.current.set(first, input);
      return;
    }
    newTab(input);
  }, [newTabPending, sessionId, gated, missing, layoutQuery.isError, loaded, newTab, t]);


  // The tab's name carries the shell's own title (OSC 0 / 2), kept here for the tabs that have no
  // xterm at the moment.
  const [titles, setTitles] = useState<Record<string, string>>({});

  /** The layout as the server has it now, after this panel's PUTs, written to the cache unless an
   * edit was made meanwhile (then it asks again, a few times). `refused`: 409, the session is being
   * deleted or stopped; the panel says so. `unknown`: it failed, or kept changing, or the panel
   * closed. */
  const fetchLayout = useCallback(async (): Promise<TerminalsInfo | 'refused' | 'unknown'> => {
    for (let i = 0; i < 3; i += 1) {
      await sync.flush();
      const v = version.current;
      let info: TerminalsInfo;
      try {
        info = await getTerminals(sessionId);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          if (mounted.current) setRefused(true);
          return 'refused';
        }
        return 'unknown';
      }
      if (!mounted.current) return 'unknown';
      if (version.current === v) {
        qc.setQueryData<TerminalsInfo>(layoutKey, info);
        setRefused(false);
        return info;
      }
    }
    return 'unknown';
  }, [sync, qc, layoutKey, sessionId]);

  /** After a pane's connection closed: whether the shell is still in the layout. A shell that left
   * (another window, a swapped slot) takes its pane with it. */
  const checkShell = useCallback(
    async (shellId: string): Promise<boolean> => {
      const r = await fetchLayout();
      if (r === 'refused') return false;
      // Cannot tell: the connection's own policy decides.
      if (r === 'unknown') return true;
      return hasShell(r.layout, shellId);
    },
    [fetchLayout],
  );

  /** × of a tab or a pane: look at the shells again, ask when one runs a command, close. The last
   * tab takes the panel with it. A second × while this runs is ignored. */
  async function requestClose(target: { tabId: string; shellId?: string }) {
    if (closing.current) return;
    closing.current = true;
    try {
      const fresh = await fetchLayout();
      if (typeof fresh === 'string') return;
      const stopping =
        target.shellId === undefined ? shellsOfTab(fresh.layout, target.tabId) : [target.shellId].filter((s) => hasShell(fresh.layout, s));
      if (stopping.length === 0) return;
      if (anyBusy(stopping, fresh.shells)) {
        const ok = await confirmAction(t(target.shellId === undefined ? 'terminal.confirmCloseTab' : 'terminal.confirmClosePane'));
        if (!ok || !mounted.current) return;
      }
      let emptied = false;
      apply((l) => {
        const next = target.shellId === undefined ? closeTab(l, target.tabId) : closePane(l, target.tabId, target.shellId);
        emptied = next.tabs.length === 0;
        return next;
      });
      if (emptied) setOpen(false);
    } finally {
      closing.current = false;
    }
  }

  const [View, setView] = useState<ComponentType<PaneViewProps> | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    if (token === null) return;
    let cancelled = false;
    loadTerminalView().then(
      (component) => {
        if (!cancelled) setView(() => component);
      },
      () => {
        viewImport = null;
        if (!cancelled) setLoadFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [token, loadAttempt]);

  const [isDragging, setIsDragging] = useState(false);
  const dragStart = useRef<{ startY: number; startHeight: number } | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  // Closing mid-drag unmounts the handle, which drops pointer capture without
  // an `endDrag`; the `.dragging` class on `<body>` (every iframe's
  // hit-testing is off for it, the Storybook dock's own rule) must not stay.
  useEffect(() => {
    return () => document.body.classList.remove(styles.dragging);
  }, []);

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    // The height on screen, not the saved one: CSS (`max-height`) may be
    // cutting the saved one, and dragging from it would do nothing until the
    // pointer got past the cut.
    const shown = panelRef.current?.getBoundingClientRect().height ?? height;
    dragStart.current = { startY: e.clientY, startHeight: shown };
    setIsDragging(true);
    document.body.classList.add(styles.dragging);
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStart.current) return;
    // The handle is above the panel: dragging up grows it.
    setHeight(clampTerminalHeight(dragStart.current.startHeight + (dragStart.current.startY - e.clientY)));
  }

  function endDrag(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStart.current) return;
    dragStart.current = null;
    setIsDragging(false);
    document.body.classList.remove(styles.dragging);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  }

  function handleResizerKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    // From the height on screen, like the drag (CSS may be cutting the saved one).
    const shown = panelRef.current?.getBoundingClientRect().height ?? height;
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHeight(clampTerminalHeight(shown + KEYBOARD_STEP));
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHeight(clampTerminalHeight(shown - KEYBOARD_STEP));
    }
  }

  let body;
  if (token === null) {
    body = <TerminalNotice state={{ kind: 'no-token' }} />;
  } else if (info?.worktree_status === 'missing') {
    // (`preparing` / `unassigned` fall through to the connection: the server waits for the
    // assignment, or starts one for this plain connect, §42.)
    // No connection while the worktree is gone (the server answers 409, which
    // the browser reports as an unexplained drop). `View` unmounts, and
    // mounts again — connecting — once the status is no longer `missing`.
    body = <TerminalNotice state={{ kind: 'worktree-missing', path: info.worktree_path }} />;
  } else if (refused) {
    body = (
      <TerminalNotice
        state={{ kind: 'layout-refused' }}
        onAction={() => {
          // The notice stays until the answer: with the old layout still in the cache, dropping it
          // first would mount the panes (and connect) for nothing, and again after a second 409.
          void layoutQuery.refetch().then((result) => {
            if (!mounted.current) return;
            setRefused(result.isError && result.error instanceof ApiError && result.error.status === 409);
          });
        }}
      />
    );
  } else if (layout === undefined && layoutQuery.isError) {
    // 409: the session is being deleted or stopped (the server refuses the layout and the shells).
    const refused = layoutQuery.error instanceof ApiError && layoutQuery.error.status === 409;
    body = (
      <TerminalNotice
        state={{ kind: refused ? 'layout-refused' : 'layout-failed' }}
        onAction={() => void layoutQuery.refetch()}
      />
    );
  } else if (loadFailed) {
    body = (
      <TerminalNotice
        state={{ kind: 'load-failed' }}
        onAction={() => {
          setLoadFailed(false);
          setLoadAttempt((n) => n + 1);
        }}
      />
    );
  } else if (View === null || layout === undefined) {
    body = <div className={styles.loading}>{t('terminal.loading')}</div>;
  } else {
    // Only the active tab has xterms (§27 「タブと分割」); the others are made when they are shown.
    const tab = activeTab(layout);
    body =
      tab === undefined ? null : (
        <TerminalPanes
          key={tab.id}
          sessionId={sessionId}
          token={token}
          tab={tab}
          focusedShell={focusedShell(layout, tab)}
          View={View}
          onFocusPane={(shellId) => apply((l) => setFocusedShell(l, tab.id, shellId), true)}
          onClosePane={(shellId) => void requestClose({ tabId: tab.id, shellId })}
          onTitle={(shellId, title) => setTitles((prev) => (prev[shellId] === title ? prev : { ...prev, [shellId]: title }))}
          checkShell={checkShell}
          whenReady={whenReady}
          takeInitialFocus={takeInitialFocus}
          onReleased={setReleased}
          waitForClick={released}
          firstInput={firstInput}
          onResize={(sizes) => apply((l) => setSizes(l, tab.id, sizes))}
        />
      );
  }

  const addBlock = layout === undefined ? null : addTabBlock(layout);
  const splitBlocked = layout === undefined ? null : splitBlock(layout);

  return (
    <>
      <div
        className={isDragging ? `${styles.resizer} ${styles.active}` : styles.resizer}
        role="separator"
        aria-orientation="horizontal"
        aria-valuenow={height}
        aria-valuemin={MIN_TERMINAL_HEIGHT}
        aria-valuemax={MAX_TERMINAL_HEIGHT}
        aria-label={t('terminal.resize')}
        tabIndex={0}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() => setHeight(DEFAULT_TERMINAL_HEIGHT)}
        onKeyDown={handleResizerKeyDown}
        title={t('common.resizeHint')}
      />
      <section ref={panelRef} className={styles.panel} style={{ height }} aria-label={t('common.terminal')} data-terminal>
        <div className={styles.header}>
          {layout !== undefined && (
            <>
              <div className={styles.tabs} role="tablist" aria-label={t('terminal.tabs')}>
                {layout.tabs.map((tab, i) => {
                  const selected = tab.id === activeTab(layout)?.id;
                  const title = tabTitle(layout, tab, titles);
                  const label = title === '' ? String(tabNumber(tab, i)) : `${tabNumber(tab, i)} ${title}`;
                  return (
                    // The close button is the tab's sibling (a tab's children are presentational), in a presentational wrapper.
                    <div key={tab.id} role="presentation" className={selected ? `${styles.tab} ${styles.tabSelected}` : styles.tab}>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        className={styles.tabLabel}
                        title={label}
                        onClick={() => apply((l) => setActiveTab(l, tab.id), true, true)}
                      >
                        {label}
                      </button>
                      <CloseButton
                        size={16}
                        focusRing="inside"
                        className={styles.tabClose}
                        onClick={() => void requestClose({ tabId: tab.id })}
                        label={t('terminal.closeTab', { n: tabNumber(tab, i) })}
                      />
                    </div>
                  );
                })}
              </div>
              {/* `aria-disabled`, not `disabled`: a disabled button shows no hover text, which is the reason. */}
              <IconButton
                size={20}
                aria-disabled={addBlock !== null}
                onClick={() => addBlock === null && newTab()}
                label={t('terminal.newTab')}
                title={addBlock === null ? t('common.withKey', { label: t('terminal.newTab'), key: 'Ctrl+Shift+`' }) : t(`terminal.${addBlock}`)}
              >
                <PlusIcon size={11} />
              </IconButton>
              <IconButton
                size={20}
                aria-disabled={splitBlocked !== null}
                onClick={() => splitBlocked === null && split()}
                label={t('terminal.split')}
                title={splitBlocked === null ? t('common.withKey', { label: t('terminal.split'), key: '⌘\\' }) : t(`terminal.${splitBlocked}`)}
              >
                <SplitIcon size={12} />
              </IconButton>
            </>
          )}
          {info !== undefined && (
            <>
              {/* Empty while the session has no slot (`preparing` / `unassigned`, §42). */}
              {info.worktree_path !== '' && (
                <span className={styles.path} title={info.worktree_path}>
                  {shortenPathStart(info.worktree_path, PATH_MAX_CHARS)}
                </span>
              )}
              {/* No commit to name while the branch has none (§79): the empty tree's SHA is not shown. */}
              {!info.head_unborn && (
                <span className={styles.sha} title={t('terminal.headTitle', { sha: info.head_sha })}>
                  {info.head_sha.slice(0, 7)}
                </span>
              )}
            </>
          )}
          <span className={styles.spacer} />
          <IconButton
            size={20}
            onClick={() => setOpen(false)}
            label={t('common.closeTerminal')}
            title={t('common.withKey', { label: t('common.close'), key: 'Ctrl+`' })}
          >
            <ChevronDownIcon size={12} />
          </IconButton>
        </div>
        <div className={styles.body}>{body}</div>
      </section>
    </>
  );
}

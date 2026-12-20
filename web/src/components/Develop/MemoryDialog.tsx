import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useBotMemory, useBotMemoryVersions, useDeleteMemoryFile, useMarkSchedulesSeen, useOpenBotFolder, useRestoreMemoryVersion, useSaveMemoryFile, useSetTidy, useTidyNow } from '../../api/queries';
import type { BotMemory, BotMemoryRestored, BotRecord } from '../../api/types';
import { useT } from '../../i18n';
import { fileText, hashOf, isFolderMissing, isMemoryChanged, memoryErrorText, tidyOffByFailures } from '../../lib/botMemory';
import { isBotGone, openFolderErrorText } from '../../lib/bots';
import { Dialog } from '../Dialog/Dialog';
import { Tabs } from '../Tabs/Tabs';
import botStyles from './BotDialog.module.css';
import styles from './MemoryDialog.module.css';
import { type MemoryEdit, MemoryFilesPane, type MemoryFilesPaneProps } from './MemoryFilesPane';
import { MemoryTidyPane, type MemoryTidyPaneProps } from './MemoryTidyPane';

export type MemoryTab = 'files' | 'tidy';

export interface MemoryDialogViewProps {
  botName: string;
  tab: MemoryTab;
  onTab: (tab: MemoryTab) => void;
  loadError: string | null;
  files: MemoryFilesPaneProps;
  tidy: MemoryTidyPaneProps;
  /** A save or a delete is under way: the dialog does not close. */
  busy: boolean;
  onClose: () => void;
}

/** The dialog as drawn (docs/design.md §84): everything comes in as props, so Storybook can show each state; `MemoryDialog` wires it to the requests. */
export function MemoryDialogView(p: MemoryDialogViewProps) {
  const t = useT();
  return (
    <Dialog title={t('memory.title', { name: p.botName })} size="lg" busy={p.busy} onClose={p.onClose}>
      <div className={botStyles.body}>
        <Tabs
          className={styles.tabs}
          aria-label={t('memory.tabs')}
          value={p.tab}
          onChange={p.onTab}
          items={[
            { id: 'files', label: t('memory.tab.files'), tabId: 'memory-tab-files', controls: 'memory-panel' },
            { id: 'tidy', label: t('memory.tab.tidy'), tabId: 'memory-tab-tidy', controls: 'memory-panel' },
          ]}
        />
        {p.loadError !== null && (
          <p className={botStyles.warn} role="alert">
            {p.loadError}
          </p>
        )}
        <div id="memory-panel" role="tabpanel" aria-labelledby={`memory-tab-${p.tab}`}>
          {/* Nothing could be read: the line above says why, and neither tab waits for what will not come. */}
          {p.loadError !== null ? null : p.tab === 'files' ? <MemoryFilesPane {...p.files} /> : <MemoryTidyPane {...p.tidy} />}
        </div>
      </div>
    </Dialog>
  );
}

type Leave = { kind: 'close' } | { kind: 'select'; path: string };

/**
 * Memory (docs/design.md §84): a bot's row "…" → Memory…. The files of its memory are read every 5 seconds; while the owner edits one, the text in the box is the dialog's own and is never replaced
 * by a read, which only tells whether the file is still what the edit began from (if not, the band offers Reload and Overwrite). Save names the hash the edit began from as `base`.
 * Leaving with an unsaved edit asks first. The "整理" tab has the daily tidy-up and the history of versions. A bot that is gone (404) closes it.
 */
export function MemoryDialog({ bot, onClose }: { bot: BotRecord; onClose: () => void }) {
  const t = useT();
  const read = useBotMemory(bot.id);
  const save = useSaveMemoryFile(bot.id);
  const del = useDeleteMemoryFile(bot.id);
  const setTidy = useSetTidy(bot.id);
  const tidyNow = useTidyNow(bot.id);
  const restore = useRestoreMemoryVersion(bot.id);
  const openFolder = useOpenBotFolder();
  const seen = useMarkSchedulesSeen(bot.id);
  const [tab, setTab] = useState<MemoryTab>('files');
  const [selected, setSelected] = useState('MEMORY.md');
  const [edit, setEdit] = useState<MemoryEdit | null>(null);
  const [deletingPath, setDeletingPath] = useState<string | null>(null);
  const [leave, setLeave] = useState<Leave | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  // The file could not be read again after a conflict: said until a read succeeds (the next one has a later `dataUpdatedAt`), then it is not true any more.
  const [staleRead, setStaleRead] = useState<{ text: string; updatedAt: number } | null>(null);
  const [tidyError, setTidyError] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<number | null>(null);
  const [restored, setRestored] = useState<BotMemoryRestored | null>(null);
  // A read kept from an earlier opening is not what the disk has: a hash taken from it would make Save fail. Only a read made since the dialog opened counts.
  const mountedAt = useRef(Date.now());
  const data: BotMemory | undefined = read.data !== undefined && read.dataUpdatedAt >= mountedAt.current ? read.data : undefined;
  const versions = useBotMemoryVersions(bot.id, tab === 'tidy');
  const versionList = versions.data !== undefined && versions.dataUpdatedAt >= mountedAt.current ? versions.data : undefined;

  const gone = (read.isError && isBotGone(read.error)) || (versions.isError && isBotGone(versions.error));
  useEffect(() => {
    if (gone) onClose();
  }, [gone, onClose]);

  // The row's warning (a tidy-up that failed 5 times and turned itself off) goes when the owner looks at the 整理 tab, as it does for Schedules and GitHub (the same call).
  const marked = useRef(false);
  const markSeen = seen.mutate;
  const offByFailures = data !== undefined && tidyOffByFailures(data.tidy);
  // Only a row that has the mark asks for it to go (`bot` is the row as it was when the dialog opened).
  const rowMarked = bot.schedule_alert;
  useEffect(() => {
    // Once for each time it turns itself off (it can fail 5 times again while the dialog stays open).
    if (!offByFailures) marked.current = false;
    else if (tab === 'tidy' && rowMarked && !marked.current) {
      marked.current = true;
      markSeen();
    }
  }, [tab, offByFailures, rowMarked, markSeen]);

  const dirty = edit !== null && edit.text !== edit.original;
  const diskHash = edit === null || data === undefined ? '' : hashOf(data.files, edit.path);
  const changedOnDisk = edit !== null && data !== undefined && (edit.conflict !== null || diskHash !== edit.base);
  const file = data?.files.find((f) => f.path === selected);
  // The confirmation goes when the file it is about is gone (read again) or another one is chosen.
  const deleting = deletingPath === selected && file !== undefined;
  // What an answer to a request may touch: only while the owner is still on the file the request was about.
  const selectedNow = useRef(selected);
  useLayoutEffect(() => {
    selectedNow.current = selected;
  });
  const saving = save.isPending || del.isPending;

  function request(next: Leave) {
    // The file that is open already: nothing to leave.
    if (next.kind === 'select' && next.path === selected) return;
    if (dirty && (next.kind === 'close' || next.path !== edit?.path)) {
      setTab('files');
      setLeave(next);
      return;
    }
    go(next);
  }
  const clearFileError = () => {
    setFileError(null);
    setStaleRead(null);
  };
  function go(next: Leave) {
    setLeave(null);
    if (next.kind === 'close') return onClose();
    setEdit(null);
    setDeletingPath(null);
    clearFileError();
    setSelected(next.path);
  }

  function fail(err: unknown, set: (text: string) => void, path?: string) {
    if (isBotGone(err)) return onClose();
    // An answer about a file the owner has left says nothing now.
    if (path !== undefined && path !== selectedNow.current) return;
    set(memoryErrorText(err, t));
  }

  function submit(base: string) {
    if (edit === null || saving) return;
    const path = edit.path;
    clearFileError();
    save.mutate(
      { path, content: edit.text, base },
      {
        onSuccess: () => {
          setEdit((e) => (e?.path === path ? null : e));
          setLeave(null);
        },
        onError: (err) => {
          if (isMemoryChanged(err)) {
            // Overwrite needs the hash of what is there now: it waits for a read made after this answer (the refetch below, or a later one if it fails).
            const at = Date.now();
            setEdit((e) => (e?.path === path ? { ...e, conflict: at } : e));
            void read.refetch().then((r) => {
              if (!r.isError) return;
              if (isBotGone(r.error)) return onClose();
              if (path === selectedNow.current) setStaleRead({ text: memoryErrorText(r.error, t), updatedAt: r.dataUpdatedAt });
            });
            return;
          }
          fail(err, setFileError, path);
        },
      },
    );
  }

  const files: MemoryFilesPaneProps = {
    files: data?.files,
    selected,
    onSelect: (path) => request({ kind: 'select', path }),
    edit,
    changedOnDisk,
    canOverwrite: data !== undefined && (edit?.conflict == null || read.dataUpdatedAt >= edit.conflict),
    onEditStart: () => {
      if (file === undefined) return;
      const text = fileText(file);
      if (text === null) return;
      clearFileError();
      setDeletingPath(null);
      setEdit({ path: file.path, text, original: text, base: file.hash, conflict: null });
    },
    onEditText: (text) => setEdit((e) => (e === null ? e : { ...e, text })),
    onEditCancel: () => {
      setEdit(null);
      clearFileError();
    },
    onSave: () => edit !== null && submit(edit.base),
    onReload: () => {
      setEdit(null);
      clearFileError();
      void read.refetch();
    },
    onOverwrite: () => submit(diskHash),
    deleting,
    onDeleteAsk: () => setDeletingPath(selected),
    onDeleteCancel: () => setDeletingPath(null),
    onDeleteConfirm: () => {
      if (file === undefined || saving) return;
      const path = file.path;
      clearFileError();
      del.mutate(
        { path, base: file.hash },
        {
          onSuccess: () => {
            setDeletingPath((d) => (d === path ? null : d));
            if (selectedNow.current === path) setSelected('MEMORY.md');
          },
          onError: (err) => {
            setDeletingPath((d) => (d === path ? null : d));
            if (isMemoryChanged(err)) {
              if (selectedNow.current === path) setFileError(t('memory.error.changedDelete'));
              void read.refetch();
              return;
            }
            fail(err, setFileError, path);
          },
        },
      );
    },
    discarding: leave !== null,
    onDiscardYes: () => leave !== null && go(leave),
    onDiscardKeep: () => setLeave(null),
    error: fileError ?? (staleRead !== null && read.dataUpdatedAt === staleRead.updatedAt ? staleRead.text : null),
    busy: saving,
    onOpenFolder: () => {
      openFolder.mutate(bot.id, {
        onError: (err) => {
          if (isBotGone(err)) return onClose();
          setFileError(openFolderErrorText(err, t));
        },
      });
    },
  };

  const tidy: MemoryTidyPaneProps = {
    tidy: data?.tidy,
    versions: versionList,
    versionsError: versions.isError && versionList === undefined && !isBotGone(versions.error) ? t('memory.history.loadFailed', { message: versions.error instanceof Error ? versions.error.message : '' }) : null,
    starting: tidyNow.isPending,
    busy: setTidy.isPending || restore.isPending,
    onToggle: (enabled) => {
      setTidyError(null);
      setTidy.mutate(enabled, { onError: (err) => fail(err, setTidyError) });
    },
    onTidyNow: () => {
      setTidyError(null);
      tidyNow.mutate(undefined, { onError: (err) => fail(err, setTidyError) });
    },
    confirmingId,
    onRestoreAsk: (id) => {
      setTidyError(null);
      setConfirmingId(id);
    },
    onRestoreCancel: () => setConfirmingId(null),
    onRestoreConfirm: (v) => {
      setTidyError(null);
      setRestored(null);
      restore.mutate(v.id, {
        onSuccess: (done) => {
          setConfirmingId(null);
          setRestored(done);
        },
        onError: (err) => {
          setConfirmingId(null);
          fail(err, setTidyError);
        },
      });
    },
    restored,
    error: tidyError,
  };

  const loadError =
    read.isError && data === undefined && !isBotGone(read.error)
      ? isFolderMissing(read.error)
        ? memoryErrorText(read.error, t)
        : t('memory.loadFailed', { message: read.error instanceof Error ? read.error.message : '' })
      : null;
  return <MemoryDialogView botName={bot.name} tab={tab} onTab={setTab} loadError={loadError} files={files} tidy={tidy} busy={saving} onClose={() => request({ kind: 'close' })} />;
}

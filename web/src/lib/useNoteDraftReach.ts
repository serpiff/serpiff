// The Develop changes' unsent note draft that no surface on screen draws (docs/design.md §103 「メモ」, Issue #1540): what the screen reads to tell, and
// the actions the band's line offers. The reads are the ones the surfaces themselves use (the diff's file list, `Files`' tree, the full file's text), so they cost nothing
// extra; each is made only while the draft's surface needs it.

import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { sourceQueryOptions, useFiles, useTreeFiles } from '../api/queries';
import type { DevelopRange } from './developChanges';
import { useDiffSource } from './diffSource';
import { currentFullFile, sourceTextLines } from './fullFile';
import { noteDraftPlace, noteDraftReach } from './worktreeNoteDraft';
import type { NoteDraftReach, NoteDraftShow, NoteTextRead } from './worktreeNoteDraft';
import { useAppStore } from '../store';
import { lineDraftOf } from '../store';
import type { LineCommentDraft } from '../store';

export interface UnshownNoteDraft {
  /** The draft's place as the notes say it (`path:R12`). */
  place: string;
  /** Goes to where the draft is drawn; `null` when there is nowhere known. */
  show: (() => void) | null;
  /** Closes the draft. */
  discard: () => void;
}

/** The draft's fields that decide where it is drawn, as one string: typing in it does not change it, so the screen does not draw again with every key. */
function draftKey(d: ReturnType<typeof useAppStore.getState>['commentDraft']): string | null {
  if (d?.subject !== 'line' || d.noteSurface === undefined || d.text.trim() === '') return null;
  return JSON.stringify([d.noteSurface, d.path, d.side, d.line, d.startLine, d.noteRange ?? null]);
}

/**
 * The state of the note draft with text (§103 「メモ」): `reach` is where it stands and `unshown` is set only while it is known not to be drawn anywhere on screen
 * (`null` while a read decides, so a range that was just changed does not flash the line). `changesRange`: the range the snapshot read last is of.
 */
export function useNoteDraftReach({
  sessionId,
  range,
  hasPrTarget,
  changesRange,
  enabled,
  onRange,
}: {
  sessionId: number;
  range: DevelopRange;
  hasPrTarget: boolean;
  changesRange: string | null;
  /** Notes are on here (not the narrow screen). */
  enabled: boolean;
  onRange: (range: DevelopRange) => void;
}): { reach: NoteDraftReach | null; unshown: UnshownNoteDraft | null } {
  const key = useAppStore((s) => (enabled ? draftKey(s.commentDraft) : null));
  // The draft's own object, taken again only when a field that decides where it is drawn changes (not with its text).
  const draft = useMemo<LineCommentDraft | null>(() => (key === null ? null : lineDraftOf(useAppStore.getState().commentDraft)), [key]);
  const surface = draft?.noteSurface;

  const { snapshot } = useDiffSource();
  const diffDraft = surface === 'diff' && range !== 'files';
  const filesQuery = useFiles(sessionId, { enabled: diffDraft });
  const treeQuery = useTreeFiles(sessionId, surface === 'files' && range === 'files' ? snapshot : null);
  const filesOpen = useAppStore((s) => s.developFiles[sessionId]?.path ?? null);
  const panePath = useAppStore((s) => currentFullFile(s.fullFile)?.path ?? null);
  const filesTextOf = surface === 'files' && range === 'files' && filesOpen === draft?.path;
  const paneTextOf = surface === 'pane' && panePath === draft?.path;
  // The same read the text itself makes (the same key), for the number of lines.
  const source = useQuery({ ...sourceQueryOptions(sessionId, draft?.path ?? ''), enabled: filesTextOf || paneTextOf, retry: false });

  const diffRead = changesRange === range && !filesQuery.isPlaceholderData ? filesQuery.data : undefined;
  const diffPaths = useMemo(() => (diffRead === undefined ? null : new Set(diffRead.map((f) => f.path))), [diffRead]);
  const tree = treeQuery.isPlaceholderData ? null : (treeQuery.data ?? null);
  const sourceData = source.data;
  const sourceError = source.isError;
  const textRead = useMemo<NoteTextRead>(() => {
    if (sourceData !== undefined) {
      const lines = sourceTextLines(sourceData);
      return lines === null ? 'unreadable' : { lines: lines.length };
    }
    return sourceError ? 'unreadable' : null;
  }, [sourceData, sourceError]);
  const reach = useMemo(
    () => (draft === null ? null : noteDraftReach(draft, { shown: range, hasPrTarget, diffPaths, tree, filesOpen, filesText: textRead, pane: { path: panePath, text: textRead } })),
    [draft, range, hasPrTarget, diffPaths, tree, filesOpen, panePath, textRead],
  );

  const showTo = useCallback(
    (target: NoteDraftShow, d: LineCommentDraft) => {
      if (target.kind === 'range') onRange(target.range);
      else if (target.kind === 'files') {
        if (range !== 'files') onRange('files');
        useAppStore.getState().setDevelopFilesPath(sessionId, d.path, d.line, d.startLine ?? d.line);
      } else useAppStore.getState().openFullFile({ path: d.path, line: d.line, start: d.startLine ?? d.line, end: d.line, scope: null });
    },
    [sessionId, range, onRange],
  );
  const unshown = useMemo<UnshownNoteDraft | null>(() => {
    if (draft === null || reach === null || reach.status !== 'hidden') return null;
    const show = reach.show;
    return {
      place: noteDraftPlace(draft),
      show: show === null ? null : () => showTo(show, draft),
      discard: () => useAppStore.getState().closeCommentDraft(),
    };
  }, [draft, reach, showTo]);
  return { reach, unshown };
}

/** `flashKey`'s counter: a key is never used twice, so a line that comes back later does not flash for an old one (`useFlash`'s `scope`). */
let nextFlashKey = 1;

/**
 * What a "+" that a draft with text kept does (the notes' context's `reveal`): if that draft is drawn nowhere, `flashKey` changes (the band's line lights, §103 「メモ」).
 * `reveal` never changes (every line of the diff reads it through the context): what it reads is held in a ref.
 */
export function useLightUnshown(reach: NoteDraftReach | null): { flashKey: number; reveal: () => void } {
  const [flashKey, setFlashKey] = useState(0);
  const latest = useRef(reach);
  useEffect(() => {
    latest.current = reach;
  });
  const reveal = useCallback(() => {
    if (latest.current?.status === 'hidden') setFlashKey(++nextFlashKey);
  }, []);
  return { flashKey, reveal };
}

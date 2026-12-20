import { useCallback, useEffect, useRef, useState } from 'react';

import { useDefinition, useHover, useLspScope, useSource, useTokenKind, isSettledIdentifier } from '../../api/queries';
import type { DeclRef } from '../../api/types';
import { pickerTitle } from '../../lib/definitionCandidates';
import { fullFileOpenOf, resolvePaneClick } from '../../lib/fullFile';
import type { FullFileTarget } from '../../lib/fullFile';
import { identifierUnderPoint, useHoverIdentifier } from '../../lib/useHoverIdentifier';
import { useJumpTo } from '../../lib/useJumpTo';
import { useFlashPhase } from '../../lib/useFlash';
import { useLspGate } from '../../lib/useLspGate';
import type { IdentifierClickArgs } from '../../lib/identifierClick';
import { beginIdentifierClick, endIdentifierClick, showClickReason } from '../../lib/identifierClick';
import { useIsMounted } from '../../lib/useIsMounted';
import { isLatestDefinitionClick, pendingPreparingExpired } from '../../lib/lspStartingText';
import type { Preparing } from '../../lib/lspStartingText';
import { currentT, useT } from '../../i18n';
import { hoverReason, statusReason } from '../../lib/lspUnavailableText';
import { implementationProbeStep, shouldProbeImplementation } from '../../lib/interfaceClick';
import { definitionStep, isClickedWord, outsideRepoToast } from '../../lib/peekOutcome';
import type { LspTargetKind } from '../../lib/peekOutcome';
import { useAppStore } from '../../store';

/** A click as `lib/identifierClick.ts` describes it, plus the pane target it was made on. The pane
 * has one column (the head side) and no rows of its own, so `rowIndex` and `side` are left out. */
interface FullFileClick extends Omit<IdentifierClickArgs, 'rowIndex' | 'side'> {
  nonce: number;
  path: string;
}

/**
 * Hover and Ctrl/Cmd+click inside the full-file pane (docs/design.md §36 「ペインの中での LSP」),
 * on the same parts as the diff and the peek cards: `useHoverIdentifier` (the 400ms dwell),
 * `useHover`, `useDefinition`, and the click-sequence rules of `lib/lspStartingText.ts` (§10: a
 * newer click drops an older one still waiting). Ctrl+click moves the pane to the definition
 * (`openFullFile`, pushed onto the pane's own history — never a nested peek); Ctrl+Shift+click
 * does the same unless the target is a declaration in the diff, which is a `jumpTo` (§11).
 * What each click does is `lib/fullFile.ts`'s `resolvePaneClick`.
 */
export function useFullFileLsp(sessionId: number, target: FullFileTarget, options: { jumpAsPush?: boolean } = {}) {
  const { jumpAsPush = false } = options;
  const openFullFile = useAppStore((s) => s.openFullFile);
  const pinUsagesAt = useAppStore((s) => s.pinUsagesAt);
  const awaitUsagesRoot = useAppStore((s) => s.awaitUsagesRoot);
  const scope = useLspScope();
  const { jumpTo } = useJumpTo(sessionId);
  const { allowed, language, status } = useLspGate(sessionId, target.path);
  // Some language serves this file: hover and click are wired even when the gate stops the request,
  // to say why (docs/design.md §8 「出ない理由を見せる」).
  const served = language !== null;

  const hoverPointer = useHoverIdentifier();
  const hoverIsIdentifier = isSettledIdentifier(
    useTokenKind(sessionId, target.path, hoverPointer.target?.line, hoverPointer.target?.ident.charStart, hoverPointer.target !== null),
  );
  const hoverQuery = useHover(
    sessionId,
    target.path,
    hoverPointer.target?.line,
    hoverPointer.target?.ident.charStart,
    allowed && hoverPointer.target !== null && hoverIsIdentifier,
  );
  const t = useT();
  const hoverReasonShown =
    hoverPointer.target !== null && hoverIsIdentifier && (!allowed || !hoverQuery.data) ? hoverReason(status, language, allowed ? hoverQuery.error : null, t) : null;
  // A Ctrl/Cmd+click that resolves to a line already on screen flashes it (no toast). Tied to the
  // place it was made for: the pane moving on drops it.
  const [lineFlash, setLineFlash] = useState<{ nonce: number; line: number; targetNonce: number } | null>(null);
  const lineFlashNonce = useRef(0);
  const lineFlashPhase = useFlashPhase(lineFlash !== null, lineFlash?.nonce ?? null);
  const flashLine = lineFlash !== null && lineFlashPhase !== null && lineFlash.targetNonce === target.nonce ? { line: lineFlash.line, phase: lineFlashPhase } : null;

  const [pendingState, setPending] = useState<{
    nonce: number;
    line: number;
    character: number;
    /** The clicked word's end (Unicode scalars, like `character`), for "the target is the clicked word". */
    end: number;
    intent: 'peek' | 'jump';
    /** Which question the click asked: `lsp/definition` or (with Option) `lsp/implementation`. */
    kind: LspTargetKind;
    /** Set while the implementation probe of a Cmd+click is the query asked (docs/design.md §10 「interface
     * 越しの呼び出しでは Cmd+クリックで実装を開く」): the `definition` step's own target. It is `SplitDiff`'s
     * `probe.definition`; there is no call-mark path here, so no `ask` / `probed` either. */
    probe: DeclRef | null;
    at: number;
    seq: number;
    /** The click's position in the viewport: where a candidates list opens. */
    x: number;
    y: number;
    /** The clicked line cell: the list closes only when a scroller holding it scrolls. */
    anchor: HTMLElement;
  } | null>(null);
  // The list of several definitions (docs/design.md §10 「定義が複数あるとき」, §36), kept here with
  // the click that produced it. `nonce` ties it to the place the pane showed then; `seq` is that
  // click's number — a newer Ctrl/Cmd+click anywhere makes it stale.
  const [pickerState, setPicker] = useState<{
    nonce: number;
    candidates: DeclRef[];
    intent: 'peek' | 'jump';
    kind: LspTargetKind;
    click: { path: string; line: number };
    point: { x: number; y: number };
    anchor: HTMLElement;
    seq: number;
  } | null>(null);
  const picker = pickerState !== null && pickerState.nonce === target.nonce ? pickerState : null;
  // A click made for another place (the pane has moved since) is void: its line is in another file.
  const pending = pendingState !== null && pendingState.nonce === target.nonce ? pendingState : null;
  const sawNotReady = useRef<Preparing>(false);

  const definitionQuery = useDefinition(sessionId, target.path, pending?.line, pending?.character, pending !== null, pending ? (pending.probe ? 'implementation' : pending.kind) : 'definition');
  const scopeCommit = scope.commit;
  // What a click does with ONE chosen definition (§36): the single remaining candidate or the one
  // picked from the list. What each does is `resolvePaneClick`.
  const openCandidate = useCallback(
    (found: DeclRef, intent: 'peek' | 'jump', click: { path: string; line: number }, kind: LspTargetKind, seq: number, point: { x: number; y: number }) => {
      switch (resolvePaneClick(found, intent, click)) {
        case 'none':
          break;
        case 'jump':
          // The `Files` range has no diff to jump in (§103): the declaration opens in the pane beside, as a Ctrl+click would.
          if (jumpAsPush) {
            openFullFile(fullFileOpenOf(found, scopeCommit));
            break;
          }
          jumpTo(found.path, found.key!);
          // A jump goes to the diff, so keys from here on (Esc included) are the diff's.
          document.querySelector<HTMLElement>('[data-diff-scroll]')?.focus({ preventScroll: true });
          break;
        case 'outside':
          showClickReason(seq, point, outsideRepoToast(kind, currentT()));
          break;
        case 'push':
          openFullFile(fullFileOpenOf(found, scopeCommit));
          break;
      }
    },
    [jumpTo, openFullFile, scopeCommit, jumpAsPush],
  );
  useEffect(() => {
    if (!pending || definitionQuery.isPending) return;
    if (language === null) {
      // The file lost its language (`lsp/status` changed under the click): nothing to ask about.
      endIdentifierClick(pending.seq);
      // eslint-disable-next-line react/set-state-in-effect
      setPending(null);
      return;
    }
    // `lib/peekOutcome.ts`'s `definitionStep`, shared with `SplitDiff` and `PeekPanel` (docs/design.md
    // §8 「出ない理由を見せる」): wait while the server is not ready (the query asks again by itself),
    // a toast for each reason, a flash when the target is already on screen, or a target to act on.
    const pointer = { x: pending.x, y: pending.y };
    const clicked = { path: target.path, line: pending.line };
    // The clicked line is inside the definition's declaration: it is already on screen.
    const isVisible = (found: DeclRef) => resolvePaneClick(found, pending.intent, clicked) === 'none';
    const isClickSite = (found: DeclRef) => isClickedWord(found, { path: target.path, line: pending.line, start: pending.character, end: pending.end });
    // The implementation probe of a Cmd+click (`lib/interfaceClick.ts`): switch to the implementation
    // or open the definition, silently. Both queries are the one click (same `seq` and `at`).
    if (pending.probe) {
      const probe = implementationProbeStep({
        language,
        error: definitionQuery.isError ? definitionQuery.error : null,
        data: definitionQuery.data,
        fetching: definitionQuery.isFetching,
        latest: isLatestDefinitionClick(pending.seq),
        definition: pending.probe,
        visible: isVisible,
        isClickSite,
        t: currentT(),
      });
      if (probe.kind === 'idle') return;
      endIdentifierClick(pending.seq);
      if (probe.kind === 'switch') {
        if (probe.step.kind === 'target') {
          openCandidate(probe.step.target, pending.intent, clicked, 'implementation', pending.seq, pointer);
        } else {
          // eslint-disable-next-line react/set-state-in-effect
          setPicker({ nonce: pending.nonce, candidates: probe.step.candidates, intent: pending.intent, kind: 'implementation', click: clicked, point: pointer, anchor: pending.anchor, seq: pending.seq });
        }
      } else if (probe.kind === 'fallback') {
        openCandidate(pending.probe, pending.intent, clicked, pending.kind, pending.seq, pointer);
      }
      // eslint-disable-next-line react/set-state-in-effect
      setPending(null);
      return;
    }
    const step = definitionStep({
      kind: pending.kind,
      language,
      error: definitionQuery.isError ? definitionQuery.error : null,
      data: definitionQuery.data,
      latest: isLatestDefinitionClick(pending.seq),
      expired: pendingPreparingExpired(pending.at),
      sawNotReady: sawNotReady.current,
      visible: isVisible,
      isClickSite,
      t: currentT(),
    });
    if (step.kind === 'idle') return;
    if (step.kind === 'wait') {
      if (step.toast) showClickReason(pending.seq, { x: pending.x, y: pending.y }, step.toast.text, step.toast.tone, true);
      sawNotReady.current = step.preparing === 'setup' ? 'setup' : true;
      return;
    }
    // A Cmd+click whose definition is one member of a type (an interface's method): ask
    // `implementation` at the same position before opening it. The pending mark stays.
    if (pending.kind === 'definition' && shouldProbeImplementation(step)) {
      sawNotReady.current = false;
      // eslint-disable-next-line react/set-state-in-effect
      setPending({ ...pending, probe: step.target });
      return;
    }
    // The click is answered: its pending mark goes (docs/design.md §10 "待っている間の印").
    endIdentifierClick(pending.seq);
    if (step.kind === 'drop' && step.toast) showClickReason(pending.seq, { x: pending.x, y: pending.y }, step.toast.text, step.toast.tone);
    if (step.kind === 'flash') {
      lineFlashNonce.current += 1;
      // eslint-disable-next-line react/set-state-in-effect
      setLineFlash({ nonce: lineFlashNonce.current, line: step.line, targetNonce: pending.nonce });
    }
    const click = { path: target.path, line: pending.line };
    if (step.kind === 'target') openCandidate(step.target, pending.intent, click, pending.kind, pending.seq, { x: pending.x, y: pending.y });
    if (step.kind === 'many') {
      // eslint-disable-next-line react/set-state-in-effect
      setPicker({ nonce: pending.nonce, candidates: step.candidates, intent: pending.intent, kind: pending.kind, click, point: { x: pending.x, y: pending.y }, anchor: pending.anchor, seq: pending.seq });
    }
    // eslint-disable-next-line react/set-state-in-effect
    setPending(null);
  }, [pending, definitionQuery.data, definitionQuery.isError, definitionQuery.isPending, definitionQuery.isFetching, definitionQuery.error, target.path, openCandidate, language]);

  // The pane moving to another file or going away takes its pending mark with it.
  const markPath = target.path;
  useEffect(() => () => useAppStore.getState().clearPendingMarkIn({ surface: 'fullFile', path: markPath }), [markPath, target.nonce]);

  // The file read again with other content (the same query `FullFilePane` draws from): the lines the
  // mark and a click waiting for the language server were placed on are redrawn, so both end — as in
  // the main diff when its rows change (`SplitDiff`, which drops `pendingDefinition` too).
  const sourceData = useSource(sessionId, target.path).data;
  const seenSourceRef = useRef(sourceData);
  useEffect(() => {
    if (seenSourceRef.current === sourceData) return;
    seenSourceRef.current = sourceData;
    useAppStore.getState().clearPendingMarkIn({ surface: 'fullFile', path: markPath });
    // eslint-disable-next-line react/set-state-in-effect
    setPending(null);
  }, [sourceData, markPath]);

  const { onMove, onLeave, dismiss } = hoverPointer;
  const onLineHover = useCallback(
    (line: number, text: string, cell: HTMLElement, x: number, y: number) => {
      onMove('right', line, text, cell, x, y);
    },
    [onMove],
  );
  const isMounted = useIsMounted();
  // What a click does once `token-kind` says identifier: it runs after the wait, so it reads the
  // newest gate and target (set on every render); a pane that moved to another file drops the click.
  const afterTokenKindRef = useRef<(click: FullFileClick, seq: number) => void>(() => undefined);
  useEffect(() => {
    afterTokenKindRef.current = ({ nonce, path, line, ident, intent, kind, clientX: x, clientY: y, cellEl: cell, commit }, seq) => {
      if (nonce !== target.nonce || path !== target.path) {
        endIdentifierClick(seq);
        return;
      }
      // The gate stopped the request (LSP off, untrusted, failed): say why instead of doing nothing.
      if (!allowed) {
        const reason = status && language ? statusReason(status, language, currentT()) : null;
        endIdentifierClick(seq);
        if (reason) showClickReason(seq, { x, y }, reason.text);
        return;
      }
      // Option+click: the clicked identifier's position is the Usages root (docs/design.md §12). Its
      // answer is the Callers panel's, which ends the pending mark (`CallsTree`).
      if (intent === 'usages') {
        pinUsagesAt({ path, line, character: ident.charStart, text: ident.text, commit });
        awaitUsagesRoot(seq);
        return;
      }
      sawNotReady.current = false;
      setPicker(null);
      setPending({ nonce, line, character: ident.charStart, end: ident.charEnd, intent, kind, probe: null, at: Date.now(), seq, x, y, anchor: cell });
    };
  });
  const onLineClick = useCallback(
    (line: number, text: string, cell: HTMLElement, x: number, y: number, intent: 'peek' | 'jump' | 'usages', kind: LspTargetKind) => {
      dismiss();
      const ident = identifierUnderPoint(cell, text, x, y);
      if (!ident) return;
      dismiss({ side: 'right', line, ident });
      // Only an identifier goes on (docs/design.md §10 "クリックの対象と待っている間の印").
      const click: FullFileClick = { nonce: target.nonce, path: target.path, line, ident, intent, kind, clientX: x, clientY: y, cellEl: cell, commit: scope.commit };
      beginIdentifierClick(
        { surface: 'fullFile', sessionId, path: target.path, line, side: 'right', ident, commit: scope.commit, point: { x, y }, cellEl: cell },
        isMounted,
        (seq) => afterTokenKindRef.current(click, seq),
      );
    },
    [dismiss, sessionId, target.nonce, target.path, scope.commit, isMounted],
  );

  const definitionPicker = picker && {
    title: pickerTitle(picker.kind, picker.candidates.length, t),
    candidates: picker.candidates,
    point: picker.point,
    anchor: picker.anchor,
    onSelect: (found: DeclRef) => {
      setPicker(null);
      // A newer Ctrl/Cmd+click (here or elsewhere) has replaced the one this list answered.
      if (isLatestDefinitionClick(picker.seq)) openCandidate(found, picker.intent, picker.click, picker.kind, picker.seq, picker.point);
    },
    onClose: () => setPicker(null),
  };

  return { allowed, served, hoverIsIdentifier, hoverPointer, hoverQuery, hoverReasonShown, flashLine, onLineHover, onLineLeave: onLeave, onLineClick, definitionPicker };
}

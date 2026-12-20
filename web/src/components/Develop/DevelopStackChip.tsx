// The stacked PR chip of the Develop header (Issue #1336, docs/design.md §74): right of the PR badge, never shrunk (the Review
// header's moves into its "…" menu instead). The one `useStack` of the Develop mode; the Review header's is not mounted here.
// A row goes to the Develop session of the PR's branch, or opens the New worktree dialog on the PR (`requestDevelopFromPr`,
// the base is §59's); one with no worktree and no way to make it (merged / closed) is disabled with the reason as its title.
// An open goes at once, with the stack answer of this session moved to the pressed entry as the cache of the one opened
// (`seedStackForMove`), so the chip stays, a spinner in place of the `≣` until the first read of that session is back (§74 「ローディング」).

import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';

import { keys, useSessions, useStack } from '../../api/queries';
import type { PrStackEntry } from '../../api/types';
import { useT } from '../../i18n';
import { developStackRowAction, developStackRowTarget, seedStackForMove, stackOfPr } from '../../lib/stackRows';
import { useAppStore } from '../../store';
import { StackChip } from '../DiffView/StackChip';
import { StackPopover } from '../DiffView/StackPopover';

interface Props {
  /** The shown row's session, which has a PR target (§68), and the PR's number (`developRowPr`, what the header's badge shows). */
  sessionId: number;
  repoId: number;
  prNumber: number;
  repo: { owner: string; name: string };
}

/** The chat's input box (`DevelopScreen`'s `CHAT_INPUT`): where the focus goes when the chip is not there after a move. */
const CHAT_INPUT = '[data-chat-input]';

export function DevelopStackChip({ sessionId, repoId, prNumber, repo }: Props) {
  const t = useT();
  const qc = useQueryClient();
  const chipRef = useRef<HTMLButtonElement>(null);
  // The session the popover is open for: choosing another row closes it.
  const [openId, setOpenId] = useState<number | null>(null);
  const query = useStack(sessionId, true, openId === sessionId);
  const sessions = useSessions().data;
  const stack = stackOfPr(query.data, prNumber);
  // The session an open went to, until its first read is over. `base` is the number of answers and failures the session's query
  // had when it was first shown after the open (the seed is in it); a count above it is the read having ended (a failure too).
  // Another session shown clears it; a refresh or a poll later is not this.
  const [first, setFirst] = useState<{ id: number; base: number | null } | null>(null);
  // The counts are on the cache entry, not in the observer's result; `fetchStatus` is read only so that the end of a read
  // (a failure too, which leaves `data` as it was) renders again.
  void query.fetchStatus;
  const entryState = qc.getQueryCache().find({ queryKey: keys.stack(sessionId), exact: true })?.state;
  const updates = (entryState?.dataUpdateCount ?? 0) + (entryState?.errorUpdateCount ?? 0);
  if (first !== null) {
    if (first.id !== sessionId) setFirst(null);
    else if (first.base === null) setFirst({ id: first.id, base: updates });
    else if (updates > first.base) setFirst(null);
  }
  const firstRead = first !== null && first.id === sessionId;
  if (openId !== null && (openId !== sessionId || stack === null)) setOpenId(null);
  // The settings popover opening (`,` or its gear, §83) closes this one, as it does Review's (HeaderBar): two popovers must not stack.
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const [prevSettingsOpen, setPrevSettingsOpen] = useState(settingsOpen);
  if (settingsOpen !== prevSettingsOpen) {
    setPrevSettingsOpen(settingsOpen);
    if (settingsOpen && openId !== null) setOpenId(null);
  }
  const open = openId === sessionId && stack !== null;
  if (stack === null) return null;

  const focusAnchor = () => {
    const el = chipRef.current?.isConnected ? chipRef.current : document.querySelector<HTMLElement>(CHAT_INPUT);
    el?.focus({ preventScroll: true });
  };
  function select(entry: PrStackEntry) {
    setOpenId(null);
    const target = developStackRowTarget(entry, repoId, sessions);
    if (target.action === 'disabled') return;
    // The focus first goes to the chip, so the dialog (create) gives it back there; after an open the chip may be gone with
    // the session it was for (the stack of the new one is not read yet), then the focus goes on `<body>`: the chat's input.
    focusAnchor();
    const { openSessionInDevelop, requestDevelopFromPr } = useAppStore.getState();
    if (target.action === 'open') {
      seedStackForMove(qc, sessionId, target.sessionId, entry);
      setFirst(target.sessionId === sessionId ? null : { id: target.sessionId, base: null });
      openSessionInDevelop(target.sessionId);
    } else requestDevelopFromPr(repoId, entry.number);
    setTimeout(() => {
      const active = document.activeElement;
      if (active === null || active === document.body) focusAnchor();
    }, 0);
  }

  return (
    <>
      <StackChip
        ref={chipRef}
        position={stack.position}
        size={stack.size}
        open={open}
        loading={firstRead ? t('stack.switching') : null}
        onClick={() => setOpenId(open ? null : sessionId)}
      />
      {open && (
        <StackPopover
          anchorRef={chipRef}
          align="start"
          stack={stack}
          repo={repo}
          rowAction={(entry) => developStackRowAction(entry, stack, repoId, sessions, t)}
          onSelect={select}
          refreshFailed={query.isError}
          onClose={() => setOpenId(null)}
        />
      )}
    </>
  );
}

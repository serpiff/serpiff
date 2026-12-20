// The "🔔 N" chip (Issue #1331, docs/design.md §59 「Review のフッターの Develop のベル」): how many Develop chats finished
// (`done`) or wait for a permission (`permission`) while the reader is in Review. Built like the "✦ N" chip
// (`SuggestionsFinishedChip.tsx`, whose popover shell and jump animation it shares through `NoticesOverflowChip.module.css`),
// left of it in the footer's right area. At 0 it is the grey, still `🔔 0`; with no Develop chat at all it is not drawn.
// No Dismiss: the server clears a bell only when the chat is connected, so a row is opened, not dismissed.

import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';

import { DEVELOP_STATUS_REVIEW_POLL_MS, useBots, useStandaloneChats, useDeletingDevelopIds, useDeletingRepoIds, useDevelopStatus, useRepos, useSessions } from '../../api/queries';
import { useT } from '../../i18n';
import { useRepoLabels } from '../../lib/useRepoLabels';
import { buildDevelopGroups, waitingBots, waitingChats, waitingStandalone } from '../../lib/develop';
import type { BotRecord, DevelopStatusEntry, StandaloneChat } from '../../api/types';
import { useCan } from '../../lib/useCan';
import { useAppStore } from '../../store';
import { BotAvatar } from '../Develop/BotAvatar';
import type { BotAvatarSource } from '../Develop/BotAvatar';
import { ClaudeDot } from '../ClaudeDot/ClaudeDot';
import { CloseButton } from '../IconButton/CloseButton';
import { BellIcon } from '../Icons/BellIcon';
import { Popover } from '../Popover/Popover';
import diffViewStyles from './DiffView.module.css';
import chipStyles from './NoticesOverflowChip.module.css';
import styles from './DevelopBellChip.module.css';

interface Props {
  /** The diff pane — where focus goes if this chip disappears or reaches 0 while focus was inside it, as in `SuggestionsFinishedChip`. */
  diffPaneRef: RefObject<HTMLElement | null>;
}

/** One row of the list: a Develop chat, a bot (docs/design.md §76) or a standalone chat (§104), with what opens it. */
interface WaitingRow {
  key: string;
  name: string;
  /** A bot's avatar (docs/design.md §88); a worktree's chat has none. */
  bot?: BotAvatarSource;
  state: 'permission' | 'done';
  open: () => void;
}

/** The waiting chats, named and ordered as the Develop list does (a worktree this window is deleting is left out, as there), then the waiting
 * bots, then the waiting standalone chats; the ones that need an answer come first. */
function useWaitingRows(status: DevelopStatusEntry[], bots: readonly BotRecord[], standalone: readonly StandaloneChat[]): WaitingRow[] {
  const t = useT();
  const sessions = useSessions().data;
  const repos = useRepos().data;
  const labels = useRepoLabels();
  const deletingIds = useDeletingDevelopIds();
  const deletingRepoIds = useDeletingRepoIds();
  const untitled = t('develop.chat.untitled');
  const newChat = t('chats.row.untitled');
  const openStandaloneInDevelop = useAppStore((s) => s.openStandaloneInDevelop);
  const openChatInDevelop = useAppStore((s) => s.openChatInDevelop);
  const openBotInDevelop = useAppStore((s) => s.openBotInDevelop);
  return useMemo(() => {
    const chats: WaitingRow[] = waitingChats(buildDevelopGroups(sessions ?? [], repos ?? [], status, labels, deletingIds, undefined, deletingRepoIds), untitled).map((c) => ({
      key: `${c.sessionId}:${c.chatId}`,
      name: c.name,
      state: c.state,
      open: () => openChatInDevelop(c.sessionId, c.chatId),
    }));
    const waiting: WaitingRow[] = waitingBots(bots).map((b) => ({ key: `bot:${b.botId}`, name: b.name, bot: { id: b.botId, icon: b.icon, color: b.color, avatar: b.avatar }, state: b.state, open: () => openBotInDevelop(b.botId) }));
    const standaloneRows: WaitingRow[] = waitingStandalone(standalone, newChat).map((c) => ({ key: `chat:${c.chatId}`, name: c.name, state: c.state, open: () => openStandaloneInDevelop(c.chatId) }));
    // `sort` is stable: the order holds within each state.
    return [...chats, ...waiting, ...standaloneRows].sort((a, b) => Number(b.state === 'permission') - Number(a.state === 'permission'));
  }, [sessions, repos, status, bots, standalone, labels, deletingIds, deletingRepoIds, untitled, newChat, openChatInDevelop, openBotInDevelop, openStandaloneInDevelop]);
}

/** Drawn only while there is a Develop chat, a bot or a standalone chat at all (`status` or the lists not empty). The body is a separate component so that it unmounts
 * when the last chat goes, and its cleanup hands focus (still on the chip) to the diff pane instead of letting it fall to `<body>`. */
export function DevelopBellChip({ diffPaneRef }: Props) {
  // Not on the Review-only page (§107): its rows open Develop. A separate component, so that nothing here (the three polls) runs there.
  const offered = useCan('developBell');
  return offered ? <DevelopBellChipReads diffPaneRef={diffPaneRef} /> : null;
}

function DevelopBellChipReads({ diffPaneRef }: Props) {
  const status = useDevelopStatus(true, DEVELOP_STATUS_REVIEW_POLL_MS).data;
  const bots = useBots(true, DEVELOP_STATUS_REVIEW_POLL_MS).data;
  const standalone = useStandaloneChats(true, DEVELOP_STATUS_REVIEW_POLL_MS).data;
  // Not drawn until the sessions and repositories are read too: with them missing every row is dropped and a grey `🔔 0` would flash.
  const sessionsRead = useSessions().data !== undefined;
  const reposRead = useRepos().data !== undefined;
  const loaded = sessionsRead && reposRead;
  // A bot or a standalone chat alone is enough: the chip is the Develop mode's bell, and their chats wait there too. A list not read yet counts as none.
  if (!loaded || status === undefined || (status.length === 0 && (bots ?? []).length === 0 && (standalone ?? []).length === 0)) return null;
  return <DevelopBellChipBody diffPaneRef={diffPaneRef} status={status} bots={bots ?? NO_BOTS} standalone={standalone ?? NO_STANDALONE} />;
}

const NO_BOTS: readonly BotRecord[] = [];
const NO_STANDALONE: readonly StandaloneChat[] = [];

function DevelopBellChipBody({ diffPaneRef, status, bots, standalone }: Props & { status: DevelopStatusEntry[]; bots: readonly BotRecord[]; standalone: readonly StandaloneChat[] }) {
  const t = useT();
  const rows = useWaitingRows(status, bots, standalone);
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const empty = rows.length === 0;
  // The last row went away: the chip stays as the grey `🔔 0`, so the list closes (render-time, as `SuggestionsFinishedChip`).
  if (empty && open) setOpen(false);

  // The same focus hand-off as `SuggestionsFinishedChip`: at 0 with focus on the chip, and when the chip goes away, it goes to the diff pane.
  useLayoutEffect(() => {
    if (empty && wrapperRef.current?.contains(document.activeElement)) diffPaneRef.current?.focus();
  }, [empty, diffPaneRef]);
  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps
      if (wrapper && wrapper.contains(document.activeElement)) diffPaneRef.current?.focus();
    };
  }, [diffPaneRef]);

  const label = empty ? t('diff.developChip.none') : t('diff.developChip.some', { n: rows.length });

  return (
    <span className={chipStyles.anchor} ref={wrapperRef}>
      {empty ? (
        <button
          type="button"
          ref={anchorRef}
          className={`${diffViewStyles.notice} ${styles.chip} ${chipStyles.chipEmpty}`}
          aria-disabled="true"
          aria-label={label}
          title={label}
        >
          <BellIcon size={10} />0
        </button>
      ) : (
        <button
          type="button"
          ref={anchorRef}
          className={`${diffViewStyles.notice} ${styles.chip} ${chipStyles.chipJump}`}
          onClick={() => setOpen((o) => !o)}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={label}
          title={label}
        >
          <BellIcon size={10} />
          {rows.length}
        </button>
      )}
      {open && <WaitingListPopover anchorRef={anchorRef} positionRef={wrapperRef} diffPaneRef={diffPaneRef} rows={rows} onClose={() => setOpen(false)} />}
    </span>
  );
}

interface PopoverProps {
  anchorRef: RefObject<HTMLButtonElement | null>;
  positionRef: RefObject<HTMLElement | null>;
  diffPaneRef: RefObject<HTMLElement | null>;
  rows: WaitingRow[];
  onClose: () => void;
}

/** One row per waiting chat or bot; a row switches to Develop and opens it. Closes on Escape or an outside pointerdown, like the "✦ N" popover. */
function WaitingListPopover({ anchorRef, positionRef, diffPaneRef, rows, onClose }: PopoverProps) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  // This panel going away with focus inside it would drop focus to `<body>`: hand it to the diff pane.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps
      if (panel && panel.contains(document.activeElement)) diffPaneRef.current?.focus();
    };
  }, [diffPaneRef]);

  return (
    <Popover anchorRef={anchorRef} positionRef={positionRef} ref={panelRef} role="dialog" aria-label={t('diff.developChip.heading')} onClose={onClose}>
      {(close) => (
        <>
          <div className={chipStyles.header}>
            <span className={chipStyles.heading}>{t('diff.developChip.heading')}</span>
            <CloseButton size={20} onClick={close} />
          </div>
          <div className={chipStyles.body}>
            {rows.map((row, i) => (
              <Fragment key={row.key}>
                {i > 0 && <div className={chipStyles.divider} />}
                <button
                  type="button"
                  className={styles.row}
                  data-testid="develop-bell-row"
                  title={row.name}
                  onClick={() => {
                    onClose();
                    row.open();
                  }}
                >
                  <span className={styles.nameCell}>
                    {row.bot !== undefined && <BotAvatar bot={row.bot} size={16} />}
                    <span className={styles.name}>{row.name}</span>
                  </span>
                  <span className={styles.status}>
                    {row.state === 'permission' ? <ClaudeDot mark="permission" /> : <BellIcon size={12} />}
                    {t(row.state === 'permission' ? 'diff.developChip.permission' : 'diff.developChip.done')}
                  </span>
                </button>
              </Fragment>
            ))}
          </div>
        </>
      )}
    </Popover>
  );
}

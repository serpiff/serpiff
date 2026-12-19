import { useId, useRef, useState } from 'react';

import type { StandaloneChat } from '../../api/types';
import { useT } from '../../i18n';
import { claudeMarks } from '../../lib/develop';
import { standaloneDisplayTitle } from '../../lib/standaloneChats';
import { IconButton } from '../IconButton/IconButton';
import { MoreIcon } from '../Icons/MoreIcon';
import { PlusIcon } from '../Icons/PlusIcon';
import { Popover } from '../Popover/Popover';
import { ClaudeMark } from './ClaudeMark';
import styles from './DevelopList.module.css';
import sectionStyles from './BotList.module.css';
import { SectionHeading } from './SectionHeading';

export interface StandaloneListProps {
  /** `undefined` until the list is read: the heading and `+` show all the same. */
  chats: readonly StandaloneChat[] | undefined;
  selectedChatId: number | null;
  onSelect: (chat: StandaloneChat) => void;
  /** The heading's `+`: makes a chat (or takes the empty one) and chooses it, with no dialog. */
  onNew: () => void;
  onRename: (chat: StandaloneChat) => void;
  onOpenFolder: (chat: StandaloneChat) => void;
  onDelete: (chat: StandaloneChat) => void;
  /** The section is folded (§59 「区画ごとに畳む」): the rows are not drawn and the heading says how many and what their Claudes are doing. */
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  /** The section's height cap (40% of the list) is lifted: the worktree section is folded, so nothing is below to leave room for. */
  uncapped?: boolean;
}

function ChatMenu({ chat, name, onRename, onOpenFolder, onDelete }: Pick<StandaloneListProps, 'onRename' | 'onOpenFolder' | 'onDelete'> & { chat: StandaloneChat; name: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const item = (key: 'chats.row.rename' | 'chats.row.openFolder' | 'chats.row.delete', run: (chat: StandaloneChat) => void, close: () => void, first: boolean, danger = false) => (
    <button
      type="button"
      role="menuitem"
      className={danger ? styles.menuItem : `${styles.menuItem} ${styles.menuItemPlain}`}
      autoFocus={first}
      onClick={() => {
        close();
        run(chat);
      }}
    >
      {t(key)}
    </button>
  );
  return (
    <>
      <IconButton
        ref={buttonRef}
        className={styles.menuButton}
        label={t('chats.row.menu', { name })}
        size={20}
        aria-haspopup="menu"
        aria-expanded={open}
        pressed={open}
        onClick={() => setOpen((v) => !v)}
      >
        <MoreIcon size={14} />
      </IconButton>
      {open && (
        <Popover anchorRef={buttonRef} role="menu" aria-label={t('chats.row.menu', { name })} width="fit" padding="menu" align="end" onClose={() => setOpen(false)}>
          {(close) => (
            <>
              {item('chats.row.rename', onRename, close, true)}
              {item('chats.row.openFolder', onOpenFolder, close, false)}
              {item('chats.row.delete', onDelete, close, false, true)}
            </>
          )}
        </Popover>
      )}
    </>
  );
}

/**
 * The Chats section at the top of the Develop list, above Bots (docs/design.md §104): a heading with `+` (a new chat, no dialog) and a row per chat
 * with the mark of what its Claude is doing (§59) and its name (`New chat` until it has one), in the order the server gives (the last to talk first). The
 * row's "…" has Rename, Open folder and Delete. The heading and `+` show with no chat at all. A row chosen shows the chat alone in the middle.
 */
export function StandaloneList({ chats, selectedChatId, onSelect, onNew, onRename, onOpenFolder, onDelete, collapsed = false, onToggleCollapsed, uncapped = false }: StandaloneListProps) {
  const t = useT();
  const rowsId = useId();
  return (
    <section className={`${sectionStyles.section}${uncapped ? ` ${sectionStyles.uncapped}` : ''}`} aria-label={t('chats.aria')}>
      <SectionHeading title={t('chats.heading')} collapsed={collapsed} count={chats?.length} marks={claudeMarks((chats ?? []).map((c) => c.claude))} rowsId={rowsId} onToggle={() => onToggleCollapsed?.()}>
        <IconButton label={t('chats.new')} size={20} onClick={onNew}>
          <PlusIcon size={12} strokeWidth={1.2} />
        </IconButton>
      </SectionHeading>
      {!collapsed && (
      <div id={rowsId} className={sectionStyles.rows}>
        {(chats ?? []).map((chat) => {
          const selected = chat.id === selectedChatId;
          const name = standaloneDisplayTitle(chat, t);
          return (
            <div key={chat.id} className={`${styles.row}${selected ? ` ${styles.rowSelected}` : ''}`} data-standalone-id={chat.id}>
              <ClaudeMark claude={chat.claude} />
              <button type="button" className={styles.rowButton} aria-current={selected ? 'true' : undefined} title={name} onClick={() => onSelect(chat)}>
                <span className={styles.line}>
                  <span className={styles.name}>{name}</span>
                </span>
              </button>
              <span className={styles.menuSlot} aria-hidden="true" />
              <ChatMenu chat={chat} name={name} onRename={onRename} onOpenFolder={onOpenFolder} onDelete={onDelete} />
            </div>
          );
        })}
      </div>
      )}
    </section>
  );
}

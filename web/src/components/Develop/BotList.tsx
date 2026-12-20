import { useId, useRef, useState } from 'react';

import type { BotRecord } from '../../api/types';
import { useT } from '../../i18n';
import { claudeMarks } from '../../lib/develop';
import { IconButton } from '../IconButton/IconButton';
import { MoreIcon } from '../Icons/MoreIcon';
import { WarningIcon } from '../Icons/WarningIcon';
import { PlusIcon } from '../Icons/PlusIcon';
import { Popover } from '../Popover/Popover';
import { BotAvatar } from './BotAvatar';
import { ClaudeMark } from './ClaudeMark';
import styles from './DevelopList.module.css';
import sectionStyles from './BotList.module.css';
import { SectionHeading } from './SectionHeading';

export interface BotListProps {
  /** `undefined` until the list is read: the heading and `+` show all the same. */
  bots: readonly BotRecord[] | undefined;
  selectedBotId: number | null;
  onSelect: (bot: BotRecord) => void;
  onNew: () => void;
  onSchedules: (bot: BotRecord) => void;
  onGithub: (bot: BotRecord) => void;
  onLookAround: (bot: BotRecord) => void;
  onMemory: (bot: BotRecord) => void;
  onEdit: (bot: BotRecord) => void;
  onOpenFolder: (bot: BotRecord) => void;
  onNewChat: (bot: BotRecord) => void;
  onDelete: (bot: BotRecord) => void;
  /** The section is folded (§59 「区画ごとに畳む」): the rows are not drawn and the heading says how many and what their Claudes are doing. */
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  /** The section's height cap (40% of the list) is lifted: the worktree section is folded, so nothing is below to leave room for. */
  uncapped?: boolean;
}

function BotMenu({ bot, onSchedules, onGithub, onLookAround, onMemory, onEdit, onOpenFolder, onNewChat, onDelete }: Pick<BotListProps, 'onSchedules' | 'onGithub' | 'onLookAround' | 'onMemory' | 'onEdit' | 'onOpenFolder' | 'onNewChat' | 'onDelete'> & { bot: BotRecord }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const item = (key: 'bots.row.schedules' | 'bots.row.github' | 'bots.row.lookAround' | 'bots.row.memory' | 'bots.row.edit' | 'bots.row.openFolder' | 'bots.row.newChat' | 'bots.row.delete', run: (bot: BotRecord) => void, close: () => void, first: boolean, danger = false) => (
    <button
      type="button"
      role="menuitem"
      className={danger ? styles.menuItem : `${styles.menuItem} ${styles.menuItemPlain}`}
      autoFocus={first}
      onClick={() => {
        close();
        run(bot);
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
        label={t('bots.row.menu', { name: bot.name })}
        size={20}
        aria-haspopup="menu"
        aria-expanded={open}
        pressed={open}
        onClick={() => setOpen((v) => !v)}
      >
        <MoreIcon size={14} />
      </IconButton>
      {open && (
        <Popover anchorRef={buttonRef} role="menu" aria-label={t('bots.row.menu', { name: bot.name })} width="fit" padding="menu" align="end" onClose={() => setOpen(false)}>
          {(close) => (
            <>
              {item('bots.row.schedules', onSchedules, close, true)}
              {item('bots.row.github', onGithub, close, false)}
              {item('bots.row.lookAround', onLookAround, close, false)}
              {item('bots.row.memory', onMemory, close, false)}
              {item('bots.row.edit', onEdit, close, false)}
              {item('bots.row.openFolder', onOpenFolder, close, false)}
              {item('bots.row.newChat', onNewChat, close, false)}
              {item('bots.row.delete', onDelete, close, false, true)}
            </>
          )}
        </Popover>
      )}
    </>
  );
}

/**
 * The Bots section at the top of the Develop list (docs/design.md §76): a heading with `+` (the New bot dialog) and a row per bot with
 * the mark of what its Claude is doing (§59), its avatar (28px, §88) and its name (and a warning when a scheduled run failed, §77); the row's "…" has Schedules, GitHub…, Look around…, Memory…, Edit…, Open folder, New chat and Delete. The heading and
 * `+` show with no bot at all. A row chosen shows the bot's chat alone in the middle.
 */
export function BotList({ bots, selectedBotId, onSelect, onNew, onSchedules, onGithub, onLookAround, onMemory, onEdit, onOpenFolder, onNewChat, onDelete, collapsed = false, onToggleCollapsed, uncapped = false }: BotListProps) {
  const t = useT();
  const rowsId = useId();
  return (
    <section className={`${sectionStyles.section}${uncapped ? ` ${sectionStyles.uncapped}` : ''}`} aria-label={t('bots.aria')}>
      <SectionHeading title={t('bots.heading')} collapsed={collapsed} count={bots?.length} marks={claudeMarks((bots ?? []).map((b) => b.claude))} rowsId={rowsId} onToggle={() => onToggleCollapsed?.()}>
        <IconButton label={t('bots.new')} size={20} onClick={onNew}>
          <PlusIcon size={12} strokeWidth={1.2} />
        </IconButton>
      </SectionHeading>
      {!collapsed && (
      <div id={rowsId} className={sectionStyles.rows}>
        {(bots ?? []).map((bot) => {
          const selected = bot.id === selectedBotId;
          return (
            <div key={bot.id} className={`${styles.row}${selected ? ` ${styles.rowSelected}` : ''}`} data-bot-id={bot.id}>
              <ClaudeMark claude={bot.claude} />
              <span className={sectionStyles.avatar}>
                <BotAvatar bot={bot} size={28} />
              </span>
              <button type="button" className={styles.rowButton} aria-current={selected ? 'true' : undefined} title={bot.display} onClick={() => onSelect(bot)}>
                <span className={styles.line}>
                  <span className={styles.name}>{bot.name}</span>
                  {bot.schedule_alert && (
                    <span className={styles.scheduleAlert} data-schedule-alert role="img" aria-label={t('bots.row.alert')} title={t('bots.row.alert')}>
                      <WarningIcon height={9} />
                    </span>
                  )}
                </span>
                <span className={styles.line}>
                  <span className={styles.branch}>{bot.title.trim() === '' ? t('bots.row.untitled') : bot.title}</span>
                </span>
              </button>
              <span className={styles.menuSlot} aria-hidden="true" />
              <BotMenu bot={bot} onSchedules={onSchedules} onGithub={onGithub} onLookAround={onLookAround} onMemory={onMemory} onEdit={onEdit} onOpenFolder={onOpenFolder} onNewChat={onNewChat} onDelete={onDelete} />
            </div>
          );
        })}
      </div>
      )}
    </section>
  );
}

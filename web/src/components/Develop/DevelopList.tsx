import { useId, useRef, useState } from 'react';

import { useT } from '../../i18n';
import { developRowKey, developRowPr, developRowSubtitle, developRowTitle, claudeMarks, groupMarks, groupWorktreeCount } from '../../lib/develop';
import type { DevelopGroup, DevelopRow, DevelopSessionRow } from '../../lib/develop';
import { marksLabel } from '../../lib/marksLabel';
import type { DevelopOrderChange } from '../../lib/developOrder';
import type { DevelopSection } from '../../lib/collapsedSections';
import { Chevron } from '../Chevron/Chevron';
import { CloseButton } from '../IconButton/CloseButton';
import { IconButton } from '../IconButton/IconButton';
import { ChatPlusIcon } from '../Icons/ChatPlusIcon';
import { MoreIcon } from '../Icons/MoreIcon';
import { PlusIcon } from '../Icons/PlusIcon';
import { RepoIcon } from '../Icons/RepoIcon';
import { Popover } from '../Popover/Popover';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import { developChecksMark } from '../../lib/sessionChecksMark';
import { developConflictMark } from '../../lib/sessionConflictMark';
import type { BranchPr } from '../../api/types';
import { ChecksMark } from '../ChecksMark/ChecksMark';
import { ConflictMark } from '../ConflictMark/ConflictMark';
import { BotList, type BotListProps } from './BotList';
import { StandaloneList, type StandaloneListProps } from './StandaloneList';
import { BranchPrBadge } from './BranchPrBadge';
import { ClaudeMark } from './ClaudeMark';
import { SectionHeading } from './SectionHeading';
import styles from './DevelopList.module.css';
import { useDevelopReorder } from './useDevelopReorder';

const NONE_PENDING: ReadonlySet<string> = new Set();
const NONE_COLLAPSED: ReadonlySet<number> = new Set();
const NONE_SECTIONS: ReadonlySet<DevelopSection> = new Set();

interface Props {
  groups: DevelopGroup[];
  /** The chosen row: its worktree's session and its chat (`null`: a session with no chat saved). */
  selectedId: number | null;
  selectedChatId?: number | null;
  /** The chosen placeholder row (a worktree being made, docs/design.md §59 「作成を裏で進める」), by its creation's key. */
  selectedCreatingKey?: string | null;
  onSelect: (row: DevelopRow) => void;
  /** New worktree (the heading's `+`); left out where it is not offered (§98: from outside, on the narrow screen), and the `+` is not drawn. */
  onNew?: () => void;
  /** The `+` of a repository's heading (hover only): `New worktree` on that repository. */
  onNewIn?: (repoId: number) => void;
  /** Left out where deleting a worktree is not offered (§98): the row's menu has no Delete. */
  onDelete?: (row: DevelopSessionRow) => void;
  /** The `✕` of a repository's heading (hover only): delete the repository (docs/design.md §59 「リポジトリの見出し」, after a confirmation the caller asks). */
  onDeleteRepo?: (group: DevelopGroup) => void;
  /** The add-session button of a row (`ChatPlusIcon`): a new chat in its worktree (a default-branch row with no session: the same as choosing it). */
  onAddChat?: (row: DevelopRow) => void;
  /** `Close session` of a row (on every row that has a chat; the last chat of a worktree is ended, not removed). */
  onCloseChat?: (row: DevelopSessionRow) => void;
  /** The chat requests in flight (`add:<session>`, `close:<session>:<chat>`): shown with `aria-busy`. */
  pending?: ReadonlySet<string>;
  /** The repository whose default-branch row is being opened (its session is being made). */
  pendingRepoId?: number | null;
  /** The Bots section above the worktrees (docs/design.md §76); left out where the list is shown without bots. */
  bots?: BotListProps;
  /** The Chats section above the Bots (docs/design.md §104); left out where the list is shown without chats. */
  standalone?: StandaloneListProps;
  /** The repositories folded (§59 「リポジトリごとに畳む」): their rows are not drawn, and the heading says how many worktrees and what their Claudes are doing. */
  collapsedRepos?: ReadonlySet<number>;
  /** The heading's toggle (the chevron, the avatar and the name are one button). */
  onToggleRepo?: (repoId: number) => void;
  /**
   * The cards were reordered (§59 「カードと並べ替え」): by dragging a repository's heading or a worktree's rows, or by ⌥↑ / ⌥↓ on the heading's toggle or a row's button.
   * Left out where reordering is not offered (§94, §98: from outside, on the narrow screen): nothing can be grabbed or moved.
   */
  onReorder?: (change: DevelopOrderChange) => void;
  /** The sections folded (§59 「区画ごとに畳む」): their rows are not drawn, and the heading says how many and what their Claudes are doing. */
  collapsedSections?: ReadonlySet<DevelopSection>;
  onToggleSection?: (section: DevelopSection) => void;
  /** The sessions and repositories have been read: until then a folded worktree heading has no count (it would say `(0)`). */
  loaded?: boolean;
}

/** The mark of a row being deleted or made: a spinner in the mark's place (docs/design.md §59 「削除を裏で進める」). */
function RemovingMark() {
  return (
    <span className={styles.markSlot} aria-hidden="true">
      <RunSpinner size={12} />
    </span>
  );
}

function RowMenu({
  row,
  onDelete,
  onCloseChat,
  busy,
}: {
  busy: boolean;
  row: DevelopSessionRow;
  onDelete?: (row: DevelopSessionRow) => void;
  onCloseChat?: (row: DevelopSessionRow) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <IconButton
        ref={buttonRef}
        className={styles.menuButton}
        label={t('develop.row.menu', { name: row.name })}
        size={20}
        aria-haspopup="menu"
        aria-busy={busy ? true : undefined}
        aria-expanded={open}
        pressed={open}
        onClick={() => setOpen((v) => !v)}
      >
        <MoreIcon size={14} />
      </IconButton>
      {open && (
        <Popover
          anchorRef={buttonRef}
          role="menu"
          aria-label={t('develop.row.menu', { name: row.name })}
          width="fit"
          padding="menu"
          align="end"
          onClose={() => setOpen(false)}
        >
          {(close) => (
            <>
              {row.chatId !== null && onCloseChat !== undefined && (
                <button
                  type="button"
                  role="menuitem"
                  className={`${styles.menuItem} ${styles.menuItemPlain}`}
                  autoFocus
                  onClick={() => {
                    close();
                    onCloseChat(row);
                  }}
                >
                  {t('develop.row.close')}
                </button>
              )}
              {row.deletable && onDelete !== undefined && (
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  autoFocus={row.chatId === null || onCloseChat === undefined}
                  onClick={() => {
                    close();
                    onDelete(row);
                  }}
                >
                  {t('develop.row.delete')}
                </button>
              )}
            </>
          )}
        </Popover>
      )}
    </>
  );
}

/** The row's PR badge, with the PR's Checks mark (Issue #1152, docs/design.md §29 「Develop の一覧」; none for neutral / not read / merged / closed) and, right of that, its conflict mark (Issue #1202, §59 「コンフリクトの印」). */
function PrMarks({ pr, row }: { pr: BranchPr; row: DevelopRow }) {
  const mark = row.session === null ? null : developChecksMark(row.session);
  const conflict = row.session !== null && developConflictMark(row.session);
  if (mark === null && !conflict) return <BranchPrBadge pr={pr} />;
  return (
    <span className={styles.prMarks}>
      <BranchPrBadge pr={pr} />
      {mark !== null && <ChecksMark mark={mark} className={styles.checksMark} />}
      {conflict && <ConflictMark className={styles.conflictMark} />}
    </span>
  );
}

/**
 * The Develop mode's worktree list (docs/design.md §59 「画面」): a heading with `+` (the New
 * worktree dialog), then the worktrees under a heading per repository (repository name, then
 * worktree name), each row (a chat of the worktree, §59 「1 つのワークツリーで複数のセッション」) with the worktree's
 * name, its branch (its chat's name from 2 chats in the worktree) and the mark of what its Claude is
 * doing; the worktree's 2nd row on has the chat's name only. The first row's add-session button adds a chat and its "…" has Close session (a row with a chat) and Delete (not on a default-branch row); the next rows' "…" has Close session only. Presentational: the screen gives it the grouped rows.
 */
export function DevelopList({
  groups,
  selectedId,
  selectedChatId = null,
  selectedCreatingKey = null,
  onSelect,
  onNew,
  onNewIn,
  onDelete,
  onDeleteRepo,
  onAddChat,
  onCloseChat,
  pending = NONE_PENDING,
  pendingRepoId = null,
  bots,
  standalone,
  collapsedRepos = NONE_COLLAPSED,
  onToggleRepo,
  onReorder,
  collapsedSections = NONE_SECTIONS,
  onToggleSection,
  loaded = true,
}: Props) {
  const t = useT();
  const listId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const reorder = useDevelopReorder(groups, onReorder, scrollRef);
  const worktreesFolded = collapsedSections.has('worktrees');
  const allRows = worktreesFolded ? groups.flatMap((g) => g.rows) : [];
  return (
    <nav className={`${styles.list}${reorder.drag !== null ? ` ${styles.reordering}` : ''}`} aria-label={t('develop.list.aria')}>
      {standalone !== undefined && (
        <StandaloneList {...standalone} collapsed={collapsedSections.has('chats')} onToggleCollapsed={() => onToggleSection?.('chats')} uncapped={worktreesFolded} />
      )}
      {bots !== undefined && <BotList {...bots} collapsed={collapsedSections.has('bots')} onToggleCollapsed={() => onToggleSection?.('bots')} uncapped={worktreesFolded} />}
      <SectionHeading
        title={t('develop.list.heading')}
        collapsed={worktreesFolded}
        count={loaded ? groups.reduce((n, g) => n + groupWorktreeCount(g.rows), 0) : undefined}
        marks={claudeMarks(allRows.map((r) => r.claude))}
        rowsId={`${listId}-worktrees`}
        onToggle={() => onToggleSection?.('worktrees')}
      >
        {onNew !== undefined && (
          <IconButton label={t('develop.new')} size={20} onClick={onNew}>
            <PlusIcon size={12} strokeWidth={1.2} />
          </IconButton>
        )}
      </SectionHeading>
      {!worktreesFolded && (
      <div ref={scrollRef} id={`${listId}-worktrees`} className={styles.scroll}>
        {groups.map((group) => {
          const repoDeleting = group.deleting === true;
          const collapsed = collapsedRepos.has(group.repo.id);
          const rowsId = `${listId}-repo-${group.repo.id}`;
          const marks = collapsed ? groupMarks(group.rows) : null;
          const summary = marks === null || marks.strongest === null ? null : { mark: marks.strongest, label: marksLabel(marks.counts, t) };
          return (
          <section key={group.repo.id} className={`${styles.group}${reorder.drag?.kind === 'repo' && reorder.drag.id === group.repo.id ? ` ${styles.dragged}` : ''}`} data-repo-card="" data-repo-id={group.repo.id} aria-label={group.heading} aria-busy={repoDeleting || undefined}>
            <div onPointerDown={reorder.repoPress(group)} className={`${styles.groupHeading}${collapsed && !repoDeleting && (onNewIn !== undefined || onDeleteRepo !== undefined) ? ` ${styles.groupFolded}` : ''}`}>
              {/* §59 「リポジトリごとに畳む」: the chevron, the avatar and the name are one toggle; the `+` and `✕` are siblings of it, so their clicks never fold. */}
              <h3 className={styles.groupName}>
                <button
                  type="button"
                  className={styles.groupToggle}
                  aria-expanded={!collapsed}
                  // The container only exists while unfolded.
                  aria-controls={collapsed ? undefined : rowsId}
                  onClick={() => onToggleRepo?.(group.repo.id)}
                  onKeyDown={reorder.repoKeyDown(group)}
                >
                  <Chevron open={!collapsed} size={12} />
                  <RepoAvatar owner={group.repo.owner} />
                  <span className={styles.groupNameText} title={group.repo.display_path}>{group.heading}</span>
                  {collapsed && <span className={styles.groupCount}>({groupWorktreeCount(group.rows)})</span>}
                </button>
              </h3>
              {repoDeleting ? (
                // §1「削除中の表示」: a state, not an action, so always shown; the `+` and `✕` are gone.
                <span className={styles.groupDeleting}>
                  <RunSpinner size={12} />
                  {t('sessions.deletingRepo')}
                </span>
              ) : (
                <>
                  {onNewIn !== undefined && (
                    <IconButton
                      size={20}
                      className={styles.groupAdd}
                      tabIndex={-1}
                      label={t('develop.newIn', { repo: group.heading })}
                      onClick={(e) => {
                        e.stopPropagation();
                        onNewIn(group.repo.id);
                      }}
                    >
                      <PlusIcon size={12} strokeWidth={1.2} />
                    </IconButton>
                  )}
                  {onDeleteRepo !== undefined && (
                    <CloseButton
                      size={20}
                      tone="danger"
                      className={styles.groupDelete}
                      tabIndex={-1}
                      label={t('sessions.deleteRepo', { repo: group.heading })}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteRepo(group);
                      }}
                    />
                  )}
                </>
              )}
              {/* A folded heading's mark is the last thing at the right edge (§59 「リポジトリごとに畳む」); the hover's `+` and `✕` take its place. */}
              {collapsed && !repoDeleting && summary !== null && (
                <span className={styles.groupMark}>
                  <ClaudeMark claude={summary.mark} label={summary.label} />
                </span>
              )}
            </div>
            {!collapsed && (
            <div id={rowsId} className={styles.worktrees}>
            {group.worktrees.map((worktree) => (
            // The worktree's card (§59 「カードと並べ替え」): all the rows of one worktree. The data attributes are what a drag finds it by.
            <div
              key={worktree.sessionId ?? worktree.creatingKey ?? `clone${group.repo.id}`}
              className={`${styles.worktree}${reorder.drag?.kind === 'worktree' && reorder.drag.id === worktree.sessionId ? ` ${styles.dragged}` : ''}`}
              onPointerDown={reorder.worktreePress(group, worktree)}
              data-worktree-card=""
              data-session-id={worktree.sessionId ?? undefined}
              data-creating-key={worktree.creatingKey ?? undefined}
              data-clone={worktree.isClone ? '' : undefined}
            >
            {worktree.rows.map((row) => {
              const creating = row.creatingKey !== null;
              const selected = creating
                ? row.creatingKey === selectedCreatingKey
                : row.session !== null
                  ? row.session.id === selectedId && row.chatId === selectedChatId
                  : pendingRepoId === row.repoId;
              const pr = developRowPr(row);
              const onFirstLine = row.chatCount >= 2 || row.isClone;
              // A row of a repository being deleted is blocked like a deleting worktree, but keeps its own mark and subtitle (the heading says it).
              const blocked = row.removing || row.repoDeleting === true;
              const removing = row.removing;
              const subtitle = removing
                ? t('develop.delete.deleting')
                : creating
                  ? t('develop.create.rowCreating')
                  : developRowSubtitle(row, t('develop.chat.untitled'));
              const hasMenu = !blocked && row.session !== null && ((row.deletable && onDelete !== undefined) || (row.chatId !== null && onCloseChat !== undefined));
              return (
                <div
                  key={developRowKey(row)}
                  className={`${styles.row}${selected ? ` ${styles.rowSelected}` : ''}${blocked ? ` ${styles.rowRemoving}` : ''}${creating ? ` ${styles.rowCreating}` : ''}`}
                  aria-busy={blocked || creating ? true : undefined}
                >
                  {removing || creating ? <RemovingMark /> : <ClaudeMark claude={row.claude} />}
                  <button
                    type="button"
                    className={styles.rowButton}
                    data-creating-key={row.creatingKey ?? undefined}
                    data-row-key={developRowKey(row)}
                    disabled={blocked}
                    aria-current={selected ? 'true' : undefined}
                    aria-busy={row.session === null && !creating && pendingRepoId === row.repoId ? true : undefined}
                    title={creating ? row.name : developRowTitle(row)}
                    onClick={() => onSelect(row)}
                    onKeyDown={reorder.rowKeyDown(group, worktree, row)}
                  >
                    {row.isFirst ? (
                      <>
                        {/* From 2 chats the 2nd line is a chat's name, and the clone's row is named by its branch: the badge is right of the 1st line. */}
                        <span className={styles.line}>
                          <span className={styles.name}>{row.name}</span>
                          {onFirstLine && pr !== null && !removing && !creating && <PrMarks pr={pr} row={row} />}
                        </span>
                        {/* With a PR the 2nd line is the badge alone (the branch is in the header); an adopted pull request's branch column (`#N`) is the badge itself. */}
                        {!onFirstLine && pr !== null && !removing && !creating ? (
                          <span className={styles.line}>
                            <PrMarks pr={pr} row={row} />
                          </span>
                        ) : (
                          <span className={styles.line}>
                            <span className={styles.branch}>{subtitle}</span>
                          </span>
                        )}
                      </>
                    ) : (
                      // The 2nd row of a worktree on: the chat's name only, centred in the height of a 2-line row.
                      <span className={styles.single}>
                        <span className={styles.sizer} aria-hidden="true">
                          <span className={styles.name}>{'\u00a0'}</span>
                          <span className={styles.branch}>{'\u00a0'}</span>
                        </span>
                        <span className={`${styles.branch} ${styles.singleText}`}>{subtitle}</span>
                      </span>
                    )}
                  </button>
                  {/* The add-session button: only the first row of a worktree has it, always shown, not on hover; the others keep the space. Its click is not a choice of the row: it is a sibling of the row's button. */}
                  {row.isFirst && !blocked && !creating && onAddChat !== undefined ? (
                    <IconButton
                      label={t('develop.row.add', { name: row.name })}
                      size={20}
                      aria-busy={row.session !== null && pending.has(`add:${row.session.id}`) ? true : undefined}
                      onClick={() => onAddChat(row)}
                    >
                      <ChatPlusIcon size={14} />
                    </IconButton>
                  ) : (
                    <span className={styles.menuSlot} aria-hidden="true" />
                  )}
                  {/* A worktree's menu never deletes the repository's own clone (its row has no Delete, unless the clone is gone, docs/design.md §59); the repository itself is deleted by the heading's `✕`. */}
                  {hasMenu ? (
                    <RowMenu
                      row={row as DevelopSessionRow}
                      onDelete={onDelete}
                      onCloseChat={onCloseChat}
                      busy={pending.has(`close:${row.session!.id}:${row.chatId}`)}
                    />
                  ) : (
                    <span className={styles.menuSlot} aria-hidden="true" />
                  )}
                </div>
              );
            })}
            </div>
            ))}
            </div>
            )}
          </section>
          );
        })}
        {reorder.line !== null && <div className={styles.dropLine} data-drop-line="" style={{ top: reorder.line.top, left: reorder.line.left, width: reorder.line.width }} aria-hidden="true" />}
      </div>
      )}
      {reorder.enabled && (
        <div role="status" aria-live="polite" className={styles.srOnly}>
          {reorder.announcement}
        </div>
      )}
    </nav>
  );
}

/**
 * The owner's avatar at the left of a repository's heading (docs/design.md §59 「リポジトリの見出し」):
 * GitHub's `<owner>.png`, read directly by the browser (no API, nothing stored). It keeps its 12px
 * place while loading (`--track-bg` circle) so the name does not move, and is replaced by `RepoIcon`
 * when it cannot be read (offline, etc.). The failure is held per repository, by this component.
 */
function RepoAvatar({ owner }: { owner: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <RepoIcon size={12} className={styles.groupIcon} />;
  return (
    <img
      className={styles.groupAvatar}
      src={`https://github.com/${encodeURIComponent(owner)}.png?size=24`}
      width={12}
      height={12}
      alt=""
      draggable={false}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

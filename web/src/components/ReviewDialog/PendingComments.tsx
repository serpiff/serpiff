import { useFileDiff } from '../../api/queries';
import type { FileDiff } from '../../api/types';
import { useT } from '../../i18n';
import { describeThreadPosition } from '../../lib/comments';
import { leadingWhitespace } from '../../lib/indentSpan';
import type { InlineRange } from '../../lib/inlineDiff';
import { threadDeclKey, threadExcerpt } from '../../lib/pendingComments';
import type { ExcerptLine, PendingListItem, PositionContext } from '../../lib/pendingComments';
import { useTheme } from '../../lib/theme';
import { Chevron } from '../Chevron/Chevron';
import { IconButton } from '../IconButton/IconButton';
import { JumpIcon } from '../Icons/JumpIcon';
import { Markdown } from '../Markdown/Markdown';
import { Badge } from '../Badge/Badge';
import styles from './ReviewDialog.module.css';

/** `line.text` with its changed ranges tinted; like the diff column's
 * `renderInline`, only the part of a range past the leading whitespace is
 * underlined. */
function ExcerptText({ line }: { line: ExcerptLine }) {
  if (line.ranges.length === 0) return <>{line.text}</>;
  const removed = line.sign === '-';
  const lead = leadingWhitespace(line.text).length;
  const parts: React.ReactNode[] = [];
  let at = 0;
  line.ranges.forEach((r: InlineRange, i: number) => {
    if (r.start > at) parts.push(line.text.slice(at, r.start));
    const body = Math.max(r.start, Math.min(r.end, lead));
    parts.push(
      <span key={i} className={removed ? styles.exRemoved : styles.exAdded}>
        {body > r.start && line.text.slice(r.start, body)}
        {body < r.end && (
          <span className={removed ? styles.exRemovedLine : styles.exAddedLine}>{line.text.slice(body, r.end)}</span>
        )}
      </span>,
    );
    at = r.end;
  });
  if (at < line.text.length) parts.push(line.text.slice(at));
  return <>{parts}</>;
}

function lineClass(line: ExcerptLine): string {
  switch (line.kind) {
    case 'removed':
      return line.inline ? styles.exLineRemovedInline : styles.exLineRemoved;
    case 'added':
      return line.inline ? styles.exLineAddedInline : styles.exLineAdded;
    case 'whitespace':
      return styles.exLineWhitespace;
    case 'context':
      return styles.exLineContext;
  }
}

/** The diff excerpt: one column — base number, head number, `-`/`+`/space,
 * text (docs/design.md §16 "送信前の pending のコメントの一覧"). No syntax
 * colour; a long line wraps. */
function Excerpt({ lines }: { lines: ExcerptLine[] }) {
  return (
    <div className={styles.excerpt} data-testid="pending-excerpt">
      {lines.map((line, i) => (
        <div key={i} className={`${styles.exLine} ${lineClass(line)}`}>
          <span className={styles.exNum}>{line.base ?? ''}</span>
          <span className={styles.exNum}>{line.head ?? ''}</span>
          <span className={styles.exSign}>{line.sign}</span>
          <span className={styles.exText}>
            <ExcerptText line={line} />
          </span>
        </div>
      ))}
    </div>
  );
}

function PendingCard({
  item,
  position,
  diff,
  onJump,
}: {
  item: PendingListItem;
  position: PositionContext;
  diff: FileDiff | undefined;
  onJump: (path: string, decl: string | null) => void;
}) {
  const theme = useTheme();
  const t = useT();
  const { thread, comment, reply } = item;
  // A file comment (Issue #801) has no excerpt, and "Go to" lands on its file (the "File comments"
  // section sits right under the file header; a collapsed file is opened by the jump).
  const excerpt = thread.subject === 'line' ? threadExcerpt(thread, position, diff) : null;
  const jump = () => onJump(thread.path, thread.subject === 'line' ? threadDeclKey(thread, position, diff, diff?.decls) : null);
  return (
    <div className={styles.pcCard}>
      <div className={styles.pcHead}>
        <span className={styles.pcPath}>{thread.path}</span>
        <span className={styles.pcPos}>{describeThreadPosition(thread, position.headMatches, t)}</span>
        {reply && <Badge look="soft">{t('common.reply')}</Badge>}
        <IconButton size={20} className={styles.pcGo} onClick={jump} label={t('review.pending.goTo')}>
          <JumpIcon size={12} />
        </IconButton>
      </div>
      {excerpt !== null && <Excerpt lines={excerpt} />}
      <Markdown rendered={comment.body_rendered} theme={theme} className={styles.pcBody} />
    </div>
  );
}

/** One file's cards: the file's diff is read once for all of them (the same
 * cache entry the diff column uses), which is why this is a component per file. */
function PendingFileGroup({
  sessionId,
  path,
  items,
  position,
  onJump,
}: {
  sessionId: number;
  path: string;
  items: PendingListItem[];
  position: PositionContext;
  onJump: (path: string, decl: string | null) => void;
}) {
  const diffQuery = useFileDiff(sessionId, path);
  return (
    <>
      {items.map((item) => (
        <PendingCard key={item.comment.id} item={item} position={position} diff={diffQuery.data} onJump={onJump} />
      ))}
    </>
  );
}

/** Items of the same file, kept in the list's order (`pendingListItems` already
 * sorted them by file, so a file's items are adjacent). */
function groupByPath(items: PendingListItem[]): { path: string; items: PendingListItem[] }[] {
  const groups: { path: string; items: PendingListItem[] }[] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last && last.path === item.thread.path) last.items.push(item);
    else groups.push({ path: item.thread.path, items: [item] });
  }
  return groups;
}

const LIST_ID = 'review-dialog-pending-list';

/**
 * `ReviewDialog`'s "Pending comments N" section (docs/design.md §16 "レビュー
 * 送信" "送信前の pending のコメントの一覧", Issue #767): a heading button
 * toggles the list, which scrolls inside itself. Whether it is open is the
 * caller's (`ReviewDialog` resets it each time the dialog opens). `items` is
 * never empty here — the caller doesn't mount this for zero comments.
 */
export function PendingComments({
  sessionId,
  items,
  position,
  open,
  onToggle,
  onJump,
}: {
  sessionId: number;
  items: PendingListItem[];
  position: PositionContext;
  open: boolean;
  onToggle: () => void;
  onJump: (path: string, decl: string | null) => void;
}) {
  const t = useT();
  return (
    <section className={styles.pending} data-open={open ? '' : undefined}>
      <button type="button" className={styles.pendingToggle} aria-expanded={open} aria-controls={LIST_ID} onClick={onToggle}>
        <Chevron open={open} size={12} />
        {t('review.pending.heading')}{' '}
        <Badge look="soft">{items.length}</Badge>
      </button>
      <div id={LIST_ID} className={styles.pendingList} hidden={!open}>
        {open &&
          groupByPath(items).map((g) => (
            <PendingFileGroup key={g.path} sessionId={sessionId} path={g.path} items={g.items} position={position} onJump={onJump} />
          ))}
      </div>
    </section>
  );
}

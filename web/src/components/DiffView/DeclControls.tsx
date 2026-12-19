import type { DeclEntry, DeclStatus } from '../../api/types';
import { useT } from '../../i18n';
import { useReadOnly } from '../../lib/diffSource';
import { DeclStatusBadge } from '../DeclStatusBadge/DeclStatusBadge';
import { ExclamationIcon } from '../Icons/ExclamationIcon';
import { Checkbox } from '../Field/Checkbox';
import styles from './DeclControls.module.css';

/** Issue #113 s2 (docs/design.md §6 "前回 Viewed 時点との差分" "トグル"):
 * the `from viewed` / `from base` pill's own props — present only for a unit
 * `sinceViewedByKey`/the fetched `since-viewed` response actually confirmed
 * has something to show (see `SplitDiff.tsx`'s own doc on why that's a
 * separate check from `DeclEntry.since_viewed` alone). `null` (not just
 * omitted) shows no pill at all — every caller passes one or the other
 * explicitly, rather than leaving it implicit via `undefined`. */
export interface SinceViewedToggleProps {
  /** `true` shows `from base` (the plain diff against the merge-base); `false`
   * (the default) shows `from viewed`. */
  vsBase: boolean;
  onToggle: () => void;
}

/** The `from viewed` / `from base` pill itself — also shown by `FileHeader` for a file without
 * declaration units (Issue #1510, docs/design.md §6), so both places look and act the same. */
export function SinceViewedPill({ vsBase, onToggle }: SinceViewedToggleProps) {
  const t = useT();
  return (
    <button
      type="button"
      className={styles.sinceViewedToggle}
      onClick={onToggle}
      title={vsBase ? t('diff.decl.vsBaseTitle') : t('diff.decl.vsViewedTitle')}
    >
      {vsBase ? t('diff.decl.vsBase') : t('diff.decl.vsViewed')}
    </button>
  );
}

interface Props {
  status: DeclStatus;
  /** "Changed since it was marked viewed" — same meaning, and reuses the
   * same `ExclamationIcon`, as `FileHeader`'s file-level `changed_since_viewed`. */
  changed: boolean;
  viewed: boolean;
  onToggleViewed: (viewed: boolean) => void;
  /** See `SinceViewedToggleProps`'s own doc. Defaults to `null` (no pill) —
   * most callers building a `DeclControls` for a non-`since_viewed` unit
   * simply omit this prop. */
  sinceViewed?: SinceViewedToggleProps | null;
}

/**
 * One declaration's controls: its A/M/D status badge (nothing for
 * `unchanged`), a "changed since viewed" mark, and the Viewed checkbox
 * itself — shared by all three places it appears (docs/design.md §7's
 * anchor-row overlay, folded row, and the sticky current-declaration
 * strip), so the three stay visually and behaviorally identical rather
 * than three separate hand-rolled copies.
 *
 * `unchanged` units are out of Viewed's scope entirely (docs/design.md
 * §6, "unchanged の宣言は確認対象外") — no checkbox AND no "changed" mark for one, on top
 * of already having no status badge (`DeclStatusBadge` itself returns
 * `null` for `unchanged`): none of the three marks apply once a unit is out
 * of scope, even when its stored `changed_since_viewed` is `true`: after a
 * rebase that only changes the base side, a declaration that is `unchanged`
 * in the PR keeps `viewed=false, changed_since_viewed=true` on the server (so
 * it shows `!` if it later becomes `modified`), but the screen never shows
 * it for an `unchanged` one (docs/design.md §6, Issue #580). A
 * folded `unchanged` row now only reaches this state via an explicit user
 * ▾ (it's no longer folded by default — see `decls.ts`'s `isFolded`), and
 * either way ends up showing only its chevron and label, plus this
 * now-empty span.
 *
 * Deliberately unpositioned (no `position: absolute`/layout of its own
 * beyond a plain flex row) — each caller places it differently (floated at
 * `right: 8px` over an anchor row's text, inline at the end of a folded
 * row, inline at the end of the sticky strip), so that's the caller's CSS,
 * not this component's.
 */
export function DeclControls({ status, changed, viewed, onToggleViewed, sinceViewed = null }: Props) {
  const t = useT();
  const inScope = status !== 'unchanged';
  // docs/design.md §28: a commit's diff has no Viewed (the status badge stays).
  const readOnly = useReadOnly();
  return (
    <span className={styles.controls}>
      <DeclStatusBadge status={status} />
      {inScope && changed && (
        <span className={styles.changed} title={t('diff.changedSinceViewed')}>
          <ExclamationIcon size={12} />
        </span>
      )}
      {inScope && sinceViewed && <SinceViewedPill {...sinceViewed} />}
      {inScope && !readOnly && (
        <Checkbox
          size="sm"
          tone="viewed"
          checked={viewed}
          onChange={(e) => onToggleViewed(e.target.checked)}
          aria-label={t('common.viewed')}
        />
      )}
    </span>
  );
}

/**
 * The rendered view's status lane controls for ONE decl (docs/design.md §19
 * "列の構成・宣言の Viewed", #1151): three slots, one per column of the parent
 * grid (`RenderedDiff.module.css`'s `.statusIcons` / `.statusIconsFold`, `22px 12px 22px`):
 * the A/M/D badge, the `!` ("changed since viewed") and the Viewed checkbox.
 * The `!` slot is always present (empty when there is no `!`) so the columns
 * never shift. Same gating as `DeclControls`: for `unchanged` all
 * three slots are empty (§6, the badge renders nothing); a commit's diff has
 * no Viewed (§28), so its checkbox slot is empty while the `!` still shows. Used by four rows: a
 * decl-anchor row, the front matter's anchor row (#650), a `declFolded`
 * summary row and an E0 (`segments: []`) trailer row.
 */
export function RenderedDeclControls({ decl, onToggleViewed }: { decl: DeclEntry; onToggleViewed: (key: string, viewed: boolean) => void }) {
  const t = useT();
  const inScope = decl.status !== 'unchanged';
  const readOnly = useReadOnly();
  return (
    <>
      <span className={styles.statusBadgeSlot}>
        <DeclStatusBadge status={decl.status} size="tree" />
      </span>
      <span className={styles.statusChangedSlot}>
        {inScope && decl.changed_since_viewed && (
          <span className={styles.statusChanged} title={t('diff.changedSinceViewed')}>
            <ExclamationIcon size={12} />
          </span>
        )}
      </span>
      <span className={styles.statusCheckboxSlot}>
        {inScope && !readOnly && (
          <Checkbox
            size="sm"
            tone="viewed"
            checked={decl.viewed}
            onChange={(e) => onToggleViewed(decl.key, e.target.checked)}
            aria-label={t('common.viewed')}
          />
        )}
      </span>
    </>
  );
}

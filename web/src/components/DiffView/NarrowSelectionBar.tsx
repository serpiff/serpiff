import { useContext } from 'react';
import { createPortal } from 'react-dom';

import { useT } from '../../i18n';
import { useJumpToRow } from '../../lib/useJumpToRow';
import { useAppStore } from '../../store';
import type { LineSelection } from '../../lib/rangeDrag';
import { selectionRangeLabel } from '../../lib/selectionLabel';
import { Button } from '../Button/Button';
import { CloseIcon } from '../Icons/CloseIcon';
import { NarrowBarSlotContext } from './narrowBarSlot';
import styles from './NarrowSelectionBar.module.css';

/**
 * The bar at the bottom of the narrow screen's diff while a line selection exists (docs/design.md §92, replacing the "+"): the
 * range, a Comment button (the "+"'s own path, `onComment`) and a × that lets go of the selection. 44px tall. `blocked` is why a
 * comment cannot be written on this selection, shown instead of enabling the button.
 */
export function NarrowSelectionBar({
  selection,
  blocked,
  sessionId,
  path,
  isInView,
  reveal,
  onOpenComment,
  onClear,
}: {
  selection: LineSelection;
  blocked: string | null;
  sessionId: number;
  path: string;
  /** Whether the selection's last line is drawn inside the diff pane now. */
  isInView: () => boolean;
  /** Brings the last line into view where `isInView` says it is not (a peek card's own line): without it the diff's `jumpToRow`. */
  reveal?: () => boolean | void | Promise<boolean | void>;
  /** The "+"'s own path (`SplitDiff`'s `onOpenComment`). */
  onOpenComment: (side: LineSelection['side'], line: number) => void;
  onClear: () => void;
}) {
  const t = useT();
  // Here, not in `SplitDiff`: only the narrow screen mounts the bar, so only it pays for this subscription.
  const jumpToRow = useJumpToRow(sessionId);
  async function comment() {
    // A line out of view is brought into view first, so the editor mounts, and takes the focus, where the reader is. If the selection
    // changed while that was under way (a tap, the cross), nothing opens.
    // `reveal` answers `false` when the line could not be brought in (its card is gone): nothing opens then.
    if (!isInView() && (reveal ? await reveal() : await jumpToRow(path, selection.side, selection.endLine)) === false) return;
    const now = useAppStore.getState().lineSelection;
    if (now !== selection) return;
    onOpenComment(selection.side, selection.endLine);
  }
  const slot = useContext(NarrowBarSlotContext);
  if (slot === null) return null;
  const range = selectionRangeLabel(selection);
  return createPortal(
    <div className={styles.bar} role="region" aria-label={t('narrow.bar.label')} data-narrow-selection-bar>
      <span className={styles.text}>
        <span className={styles.range}>{t('narrow.bar.selected', { range })}</span>
        {blocked !== null && <span className={styles.blocked}>{blocked}</span>}
      </span>
      {/* The shared primary `Button`, like the editor's Comment (docs/design.md §46); its tap area is the bar's 44px height (`.comment::after`, vertical only). */}
      <Button variant="primary" size="sm" className={styles.comment} disabled={blocked !== null} title={blocked ?? undefined} onClick={() => void comment()}>
        {t('narrow.bar.comment')}
      </Button>
      <button type="button" className={styles.clear} aria-label={t('narrow.bar.clear')} title={t('narrow.bar.clear')} onClick={onClear}>
        <CloseIcon size={14} />
      </button>
    </div>,
    slot,
  );
}

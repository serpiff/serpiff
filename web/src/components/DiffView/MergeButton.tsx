import type { PrState } from '../../api/types';
import { useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import { headerMergeButton } from '../../lib/mergeDialog';
import { useAppStore } from '../../store';
import { MergeIcon } from '../Icons/MergeIcon';
import { PrClosedIcon } from '../Icons/PrClosedIcon';
import styles from './DiffView.module.css';

/**
 * The header's Merge / Merged / Closed button (Issue #433, docs/design.md §16 「マージと close」), which
 * opens `MergeDialog` for `sessionId`: the Review header's, and the Develop header's (§68 「ヘッダーのマージの入口と片付け」).
 * `state` is the pull request's (`null`: not read yet, `Merge`). `labelHidden` hides the label with Review's
 * when the header bar is squeezed (§7 「ヘッダーバーの幅」); the title and `aria-label` keep it namable.
 */
export function MergeButton({ sessionId, state, labelHidden = false }: { sessionId: number; state: PrState | null; labelHidden?: boolean }) {
  const t = useT();
  const setMergeSessionId = useAppStore((s) => s.setMergeSessionId);
  const button = headerMergeButton(state, t);
  // Not offered from outside (§94): the outward listener does not serve the merge routes.
  const canMerge = useCan('merge');
  if (!canMerge) return null;
  return (
    <button
      type="button"
      className={
        button.kind === 'merged'
          ? `${styles.reviewButton} ${styles.mergeButtonMerged}`
          : button.kind === 'closed'
            ? `${styles.reviewButton} ${styles.mergeButtonClosed}`
            : `${styles.reviewButton} ${styles.mergeButtonOpen}`
      }
      onClick={() => setMergeSessionId(sessionId)}
      title={button.title}
      aria-label={button.label}
    >
      {button.kind === 'closed' ? <PrClosedIcon size={14} /> : <MergeIcon size={14} />}
      <span className={labelHidden ? styles.hiddenByOverflow : undefined}>{button.label}</span>
    </button>
  );
}

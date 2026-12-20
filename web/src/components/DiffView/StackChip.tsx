// The "≣ 2/3" chip (Issue #1336, docs/design.md §74 「チップ」): where the session's pull request stands in its stacked
// pull request. A button that opens `StackPopover`; what is open and where the popover goes are the caller's
// (`HeaderBar` in Review and `DevelopScreen`, and the "…" menu's row opens the same popover), so the chip only draws.
// `size` counts merged and closed entries too, as GitHub does.

import type { Ref } from 'react';

import { useT } from '../../i18n';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import diffViewStyles from './DiffView.module.css';
import styles from './StackChip.module.css';

interface Props {
  position: number;
  size: number;
  /** The popover is open: `aria-expanded`. */
  open: boolean;
  onClick: () => void;
  /** A move from this chip's popover is going on, or the session just opened is reading its stack for the first time (§74
   * 「ローディング」): a spinner in place of the `≣`, and `loading` (what is going on) in the name and the title. */
  loading?: string | null;
  /** The popover's `anchorRef`. */
  ref?: Ref<HTMLButtonElement>;
}

export function StackChip({ position, size, open, onClick, loading = null, ref }: Props) {
  const t = useT();
  const chipLabel = t('stack.chip', { position, size });
  const label = loading === null ? chipLabel : t('stack.chipBusy', { label: chipLabel, busy: loading });
  return (
    <button
      type="button"
      ref={ref}
      className={`${diffViewStyles.notice} ${styles.chip}`}
      onClick={onClick}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={label}
      aria-busy={loading !== null ? 'true' : undefined}
      title={label}
    >
      {loading === null ? <span aria-hidden="true">≣</span> : <RunSpinner size={10} />} {position}/{size}
    </button>
  );
}

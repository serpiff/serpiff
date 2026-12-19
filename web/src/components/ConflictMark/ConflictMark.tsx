import { useT } from '../../i18n';
import { WarningIcon } from '../Icons/WarningIcon';

interface Props {
  /** The wrapping span's class (the lists differ in how it takes room). */
  className?: string;
}

/**
 * The conflict mark of a Develop list row (Issue #1202, docs/design.md §59 "コンフリクトの印"): the `WarningIcon` (12px tall)
 * in a 14px frame (the visible size of the Checks circle) in a `role="img"` span whose `title` / `aria-label` is `Conflicts with the base branch`.
 * Right of the Checks mark; at rest (no entrance).
 */
export function ConflictMark({ className }: Props) {
  const t = useT();
  const label = t('sessions.conflict');
  return (
    <span className={className} role="img" title={label} aria-label={label}>
      <WarningIcon height={12} />
    </span>
  );
}

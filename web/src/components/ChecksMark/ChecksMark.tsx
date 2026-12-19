import { useT } from '../../i18n';
import type { SessionChecksMark } from '../../lib/sessionChecksMark';
import { ChecksIcon } from '../Icons/ChecksIcon';

interface Props {
  mark: SessionChecksMark;
  /** The wrapping span's class (the lists differ in how it takes room). */
  className?: string;
}

/**
 * The Checks mark of a session list row (Issue #1152, docs/design.md §29 "セッション一覧の印"): the 14px
 * `ChecksIcon` in a `role="img"` span whose `title` / `aria-label` is `Checks failing` / `running` / `passed`.
 * Shared by the Review list and the Develop list; at rest (no entrance).
 */
export function ChecksMark({ mark, className }: Props) {
  const t = useT();
  const label = t(`sessions.checks.${mark}`);
  return (
    <span className={className} role="img" title={label} aria-label={label}>
      <ChecksIcon size={14} state={mark} />
    </span>
  );
}

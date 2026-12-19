import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * The Return key's "↵" — the confirm button of the PR / branch picker dialogs
 * (`PickerQueryForm`), which does what Enter in their input does. 16-unit
 * viewBox, `currentColor` stroke, `1.4` width — this module's usual house
 * style (see `RefreshIcon`).
 */
export function EnterIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M13 3v5a2 2 0 0 1-2 2H3.5M6.5 7L3.5 10l3 3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

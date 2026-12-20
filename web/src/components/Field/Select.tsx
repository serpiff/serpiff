import type { CSSProperties, Ref, SelectHTMLAttributes } from 'react';

import styles from './Field.module.css';
import type { FieldSize } from './TextInput';

type BaseProps = Omit<SelectHTMLAttributes<HTMLSelectElement>, 'className' | 'style' | 'size' | 'multiple'> & {
  /** `md` is 28px / 13px, `sm` is 24px / 12.5px (docs/design.md §52). */
  size?: FieldSize;
  /** Sets `aria-invalid="true"` and draws the border (and focus ring) in `--danger`. */
  invalid?: boolean;
  /** Goes on the wrapper `<span>`: only the outer placement and size (margin, width, flex etc.). */
  className?: string;
  /** Goes on the wrapper `<span>`, like `className`. */
  style?: CSSProperties;
  ref?: Ref<HTMLSelectElement>;
};

/**
 * `bare` is the chosen text and a ▾ with no border or background (the chat box's foot, docs/design.md §47 「入力欄の形」).
 * A native select is as wide as its longest option, so the visible text is a `<span>` (ellipsis) and the real `<select>`
 * lies transparent over it: keyboard and screen readers stay native. It needs `displayLabel`, the text drawn for the
 * chosen option (the caller passes the chosen option's text).
 */
export type SelectProps = BaseProps & ({ variant?: 'default'; displayLabel?: undefined } | { variant: 'bare'; displayLabel: string });

/**
 * The shared `<select>` (docs/design.md §52): `appearance: none` with a ▾
 * drawn by the wrapper. The remaining props and the ref go to the `<select>`.
 * `className` and `style` go to the wrapper. A single-choice select only (`multiple` is not accepted).
 */
export function Select({ size = 'md', variant = 'default', displayLabel, invalid, className, style, ref, ...rest }: SelectProps) {
  return (
    <span
      className={className ? `${styles.selectWrap} ${className}` : styles.selectWrap}
      style={style}
      data-disabled={rest.disabled ? 'true' : undefined}
      data-variant={variant === 'bare' ? 'bare' : undefined}
      data-size={size}
    >
      {variant === 'bare' && (
        <span className={styles.selectLabel} aria-hidden="true">
          {displayLabel}
        </span>
      )}
      <select
        {...rest}
        ref={ref}
        className={`${styles.control} ${styles.select}`}
        data-size={size}
        data-variant={variant === 'bare' ? 'bare' : undefined}
        aria-invalid={invalid ? true : rest['aria-invalid']}
      />
    </span>
  );
}

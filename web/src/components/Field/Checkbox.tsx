import { useId } from 'react';
import type { CSSProperties, InputHTMLAttributes, ReactNode, Ref } from 'react';

import styles from './Field.module.css';
import type { FieldSize } from './TextInput';

export type CheckboxProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'className' | 'style' | 'size' | 'type' | 'children'
> & {
  /** Without it, give `aria-label`. With it, do not also name the input by an outer `<label htmlFor>`. */
  label?: ReactNode;
  /** A small explanation under the label (`aria-describedby`). */
  hint?: ReactNode;
  /** `md` is 13px, `sm` is 12.5px (docs/design.md §52). */
  size?: FieldSize;
  /** `viewed` paints the box green (`--ok`), the colour of a Viewed mark everywhere (docs/design.md §72);
   * the other checkboxes keep the accent. */
  tone?: 'viewed';
  /** Goes on the outer `<label>`: only the outer placement (margin, flex etc.). */
  className?: string;
  /** Goes on the outer `<label>`, like `className`. */
  style?: CSSProperties;
  ref?: Ref<HTMLInputElement>;
};

/**
 * The shared checkbox (docs/design.md §52): an OS checkbox with
 * `accent-color`, wrapped in a `<label>`. The remaining props and the ref go
 * to the `<input type="checkbox">` (a `hint` is added to its `aria-describedby`, and the label text, not the hint, is its
 * `aria-labelledby` name unless the caller passes an `aria-labelledby` or an `aria-label`); `className` and `style` go to the `<label>`.
 */
export function Checkbox({ label, hint, size = 'md', tone, className, style, ref, ...rest }: CheckboxProps) {
  const hasText = label !== undefined && label !== null && label !== false;
  const hasHint = hint !== undefined && hint !== null && hint !== false;
  const hintId = useId();
  const labelId = useId();
  const describedBy = hasHint ? [rest['aria-describedby'], hintId].filter(Boolean).join(' ') : rest['aria-describedby'];
  return (
    <label
      className={className ? `${styles.checkbox} ${className}` : styles.checkbox}
      style={style}
      data-size={size}
      data-tone={tone}
      data-text={hasText || hasHint ? 'true' : undefined}
      data-disabled={rest.disabled ? 'true' : undefined}
    >
      <input
        {...rest}
        ref={ref}
        type="checkbox"
        aria-labelledby={rest['aria-labelledby'] ?? (hasText && rest['aria-label'] === undefined ? labelId : undefined)}
        aria-describedby={describedBy}
      />
      {(hasText || hasHint) && (
        <span className={styles.text}>
          {hasText && <span id={labelId}>{label}</span>}
          {hasHint && (
            <span id={hintId} className={styles.hint}>
              {hint}
            </span>
          )}
        </span>
      )}
    </label>
  );
}

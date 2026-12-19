import type { InputHTMLAttributes, Ref } from 'react';

import styles from './Field.module.css';

export type FieldSize = 'md' | 'sm';

/** The `type`s a text field can have; checkbox / radio / range etc. are not this component's. */
export type TextInputType = 'text' | 'search' | 'email' | 'url' | 'password' | 'number' | 'tel' | 'time' | 'datetime-local' | 'date';

export type TextInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'size' | 'type'> & {
  type?: TextInputType;
  /** `md` is 28px / 13px, `sm` is 24px / 12.5px (docs/design.md §52). */
  size?: FieldSize;
  /** `--font-mono` at 12px; the height stays that of `size`. */
  mono?: boolean;
  /** Sets `aria-invalid="true"` and draws the border (and focus ring) in `--danger`. */
  invalid?: boolean;
  /** Only for the outer placement and size (margin, width, flex etc.); never overrides colour, font, padding or border. */
  className?: string;
  ref?: Ref<HTMLInputElement>;
};

/**
 * The shared text `<input>` (docs/design.md §52). The remaining props and the
 * ref go to the `<input>` as they are. `autoCapitalize` and `autoCorrect` are
 * off by default (macOS capitalises and corrects even in a WKWebView; a
 * caller's value wins, §52). Not for a borderless input inside a framed
 * container (SearchBar etc.).
 */
export function TextInput({ size = 'md', mono = false, invalid, className, ref, ...rest }: TextInputProps) {
  return (
    <input
      autoCapitalize="off"
      autoCorrect="off"
      {...rest}
      ref={ref}
      className={className ? `${styles.control} ${className}` : styles.control}
      data-size={size}
      data-mono={mono ? 'true' : undefined}
      aria-invalid={invalid ? true : rest['aria-invalid']}
    />
  );
}

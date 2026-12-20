import type { Ref, TextareaHTMLAttributes } from 'react';

import styles from './Field.module.css';

export type TextAreaProps = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'className'> & {
  /** `--font-mono` at 12px (scripts, patterns). A no-wrap field says `wrap="off"`. */
  mono?: boolean;
  /** No border, background or focus outline: the box around it draws them (the chat's message box, docs/design.md §47 「入力欄の形」). */
  bare?: boolean;
  /** Sets `aria-invalid="true"` and draws the border (and focus ring) in `--danger`. */
  invalid?: boolean;
  /** Only for the outer placement and size (margin, width, flex, min/max-height, resize); never overrides colour, font, padding or border. */
  className?: string;
  ref?: Ref<HTMLTextAreaElement>;
};

/**
 * The shared `<textarea>` (docs/design.md §52): 13px, no size steps. The
 * remaining props and the ref go to the `<textarea>` as they are.
 * `autoCapitalize` and `autoCorrect` are off by default (macOS capitalises and
 * corrects even in a WKWebView; a caller's value wins, §52).
 */
export function TextArea({ mono = false, bare = false, invalid, className, ref, ...rest }: TextAreaProps) {
  const cls = `${styles.control} ${styles.textarea}`;
  return (
    <textarea
      autoCapitalize="off"
      autoCorrect="off"
      {...rest}
      ref={ref}
      className={className ? `${cls} ${className}` : cls}
      data-mono={mono ? 'true' : undefined}
      data-bare={bare ? 'true' : undefined}
      aria-invalid={invalid ? true : rest['aria-invalid']}
    />
  );
}

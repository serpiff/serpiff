import type { ButtonHTMLAttributes, MouseEvent, Ref } from 'react';

import { RunSpinner } from '../RunSpinner/RunSpinner';
import styles from './Button.module.css';

export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';
export type ButtonFocusRing = 'outside' | 'inside';

/** The (variant, tone) pairs that exist; any other pair is a type error (docs/design.md §46). */
export type VariantTone =
  | { variant: 'primary'; tone?: 'accent' | 'ok' | 'ai' | 'warn' | 'danger' }
  | { variant?: 'secondary'; tone?: 'neutral' | 'muted' | 'danger' }
  | { variant: 'link'; tone?: 'neutral' | 'muted' | 'accent' | 'danger' };

type Native = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className'>;

export type ButtonProps = Native &
  VariantTone & {
    size?: ButtonSize;
    /** A spinner before the label; `aria-busy`, and the button cannot be pressed. */
    busy?: boolean;
    /**
     * Where the focus-visible ring is drawn. `inside` is for a button whose
     * outside ring would be cut by a clipping or covering neighbour (`overflow`
     * other than visible within 4px of the button, e.g. a ButtonRow flush with
     * a scrolling popover body, or a panel heading row under the header bar;
     * docs/design.md §46, §51).
     */
    focusRing?: ButtonFocusRing;
    /** Only for the outer placement (margin etc.); never overrides colour or size. */
    className?: string;
    ref?: Ref<HTMLButtonElement>;
  };

/**
 * The shared text button (docs/design.md §46). `variant` x `tone` picks the
 * colour, `size` the height. `type` defaults to `button` so a button inside a
 * form never submits by accident; a submit says `type="submit"`. With
 * `aria-disabled="true"` it looks disabled but stays focusable, and `onClick`
 * is not called.
 *
 * Only `onClick` is held back for `aria-disabled` / `busy`: the click still
 * bubbles to parents, and mousedown and the like are still delivered.
 *
 * `link` is for text-only buttons in a row of buttons, not for an inline link
 * inside a sentence (it has a height).
 */
export function Button({
  variant = 'secondary',
  tone,
  size = 'md',
  busy = false,
  focusRing = 'outside',
  type = 'button',
  className,
  onClick,
  children,
  ref,
  ...rest
}: ButtonProps) {
  const inert = busy || rest['aria-disabled'] === true || rest['aria-disabled'] === 'true';
  const handleClick = (e: MouseEvent<HTMLButtonElement>) => {
    if (inert) {
      e.preventDefault();
      return;
    }
    onClick?.(e);
  };
  return (
    <button
      {...rest}
      ref={ref}
      type={type}
      className={className ? `${styles.button} ${className}` : styles.button}
      data-variant={variant}
      data-tone={tone ?? defaultTone(variant)}
      data-size={size}
      data-focus-ring={focusRing === 'inside' ? 'inside' : undefined}
      aria-busy={busy || undefined}
      aria-disabled={busy ? true : rest['aria-disabled']}
      onClick={handleClick}
    >
      {busy && <RunSpinner size={size === 'xs' ? 9 : 11} className={styles.spinner} />}
      <span className={styles.label}>{children}</span>
    </button>
  );
}

function defaultTone(variant: 'primary' | 'secondary' | 'link'): 'accent' | 'neutral' {
  return variant === 'primary' ? 'accent' : 'neutral';
}

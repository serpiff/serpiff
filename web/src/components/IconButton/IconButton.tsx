import type { ButtonHTMLAttributes, MouseEvent, Ref } from 'react';

import styles from './IconButton.module.css';

export type IconButtonSize = 16 | 20 | 22 | 24;
export type IconButtonFrame = 'outline' | 'ghost';
export type IconButtonTone = 'neutral' | 'muted' | 'danger';
export type IconButtonFocusRing = 'outside' | 'inside';

type Native = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'title'>;

/** `stateInIcon` only makes sense with `pressed`, so it requires it (docs/design.md §51). */
type Toggle =
  | {
      /** Toggle state: sets `aria-pressed`, and (unless `stateInIcon`) a background. */
      pressed?: boolean;
      stateInIcon?: false;
    }
  | {
      pressed: boolean;
      /** The icon itself draws the state: `aria-pressed` only, no background. */
      stateInIcon: true;
    };

export type IconButtonProps = Native &
  Toggle & {
  /** Used for both `aria-label` and `title`. */
  label: string;
  /** Only when the tooltip differs from the label (e.g. a shortcut is added). */
  title?: string;
  size?: IconButtonSize;
  frame?: IconButtonFrame;
  tone?: IconButtonTone;
  /**
   * Where the focus-visible ring is drawn. `inside` is for a button whose
   * outside ring would be cut by a clipping or covering neighbour (an
   * `overflow: hidden` frame less than 4px from the button, e.g. Aa / .* inside
   * the search box, or a panel heading row under the header bar;
   * docs/design.md §51).
   */
  focusRing?: IconButtonFocusRing;
  /**
   * Only for the outer placement (margin, `overflow`, etc.), for showing /
   * hiding the button, and for the icon's own stroke width; never overrides
   * the button's colour or size. The only exceptions are the header's
   * Refresh attention border and the open More menu's background
   * (docs/design.md §51), written at (0,3,0) to win over the frame. A rule that hides / shows it with
   * `display` must have specificity (0,2,0) or more (`.close[data-size]
   * { display: none }`, `.pane:hover .close`): the button itself sets
   * `display` at (0,1,0), so otherwise CSS load order decides. `visibility` /
   * `opacity` are not set by the button, so rules for them do not clash.
   */
  className?: string;
  ref?: Ref<HTMLButtonElement>;
};

/**
 * The shared icon-only button (docs/design.md §51). The icon is `children`
 * (a glyph such as `Aa` also works: the button sets `font-size: 12px`, and the
 * caller picks weight / family on its own child element).
 * `type` defaults to `button`. With `aria-disabled="true"` it looks disabled
 * but stays focusable, and `onClick` is not called.
 *
 * Only `onClick` is held back for `aria-disabled`: the click still bubbles to
 * parents, and mousedown and the like are still delivered.
 */
export function IconButton({
  label,
  title,
  size = 22,
  frame = 'ghost',
  tone = 'muted',
  focusRing = 'outside',
  pressed,
  stateInIcon = false,
  type = 'button',
  className,
  onClick,
  children,
  ref,
  ...rest
}: IconButtonProps) {
  const inert = rest['aria-disabled'] === true || rest['aria-disabled'] === 'true';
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
      aria-label={label}
      title={title ?? label}
      aria-pressed={pressed === undefined ? rest['aria-pressed'] : pressed}
      data-size={size}
      data-frame={frame}
      data-tone={tone}
      data-focus-ring={focusRing === 'inside' ? 'inside' : undefined}
      data-pressed={pressed && !stateInIcon ? 'true' : undefined}
      onClick={handleClick}
    >
      {children}
    </button>
  );
}

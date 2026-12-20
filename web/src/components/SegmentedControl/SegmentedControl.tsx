import { useRef } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import styles from './SegmentedControl.module.css';

export interface SegmentedOption<Value extends string> {
  value: Value;
  label: ReactNode;
  /** The segment cannot be chosen (and is skipped by the arrow keys); `title` says why. */
  disabled?: boolean;
  title?: string;
  /** For Storybook only: forces the hover / focus look (docs/design.md §46). */
  'data-preview-state'?: 'hover' | 'focus';
}

interface Props<Value extends string> {
  options: readonly SegmentedOption<Value>[];
  value: Value;
  onChange: (value: Value) => void;
  /** Name the group with one of these. */
  'aria-label'?: string;
  'aria-labelledby'?: string;
  /** Fills the width of the parent, the segments sharing it (a popover's row). Otherwise it is as wide as its labels. */
  stretch?: boolean;
  /** Only for the outer placement (margin etc.); never overrides the look (docs/design.md §46). */
  className?: string;
}

/**
 * The shared segmented control (docs/design.md §53): a `radiogroup` of `radio` buttons choosing one
 * of a few values. The selected one alone is in the Tab order (roving tabindex); ←/↑ and →/↓ move
 * the selection to the previous / next and wrap round at the ends, Home / End to the first / last,
 * and the moved-to one is focused. (Not for a button that toggles one thing: that is `aria-pressed`.)
 */
export function SegmentedControl<Value extends string>({
  options,
  value,
  onChange,
  stretch = false,
  className,
  ...rest
}: Props<Value>) {
  const ref = useRef<HTMLDivElement>(null);

  function onKeyDown(e: KeyboardEvent) {
    const n = options.length;
    const from = options.findIndex((o) => o.value === value);
    // A disabled segment is stepped over: the next enabled one in the direction (none: stay).
    const step = (start: number, dir: 1 | -1): number => {
      for (let k = 1; k <= n; k++) {
        const i = (((start + dir * k) % n) + n) % n;
        if (options[i]!.disabled !== true) return i;
      }
      return from;
    };
    let to: number;
    // With nothing selected, → goes to the first and ← to the last.
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') to = step(from, 1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') to = from === -1 ? step(n, -1) : step(from, -1);
    else if (e.key === 'Home') to = step(-1, 1);
    else if (e.key === 'End') to = step(n, -1);
    else return;
    e.preventDefault();
    if (to === from) return;
    onChange(options[to]!.value);
    ref.current?.querySelectorAll<HTMLElement>('[role="radio"]')[to]?.focus();
  }

  const anySelected = options.some((o) => o.value === value);
  return (
    <div
      ref={ref}
      className={className ? `${styles.group} ${className}` : styles.group}
      role="radiogroup"
      aria-label={rest['aria-label']}
      aria-labelledby={rest['aria-labelledby']}
      data-stretch={stretch ? 'true' : undefined}
      onKeyDown={onKeyDown}
    >
      {options.map((o, i) => {
        const checked = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked || (!anySelected && i === 0) ? 0 : -1}
            className={styles.segment}
            data-preview-state={o['data-preview-state']}
            disabled={o.disabled}
            title={o.title}
            onClick={() => onChange(o.value)}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

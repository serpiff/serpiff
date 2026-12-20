import { useRef } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { flushSync } from 'react-dom';

import styles from './Tabs.module.css';

export type TabsSize = 'md' | 'sm';

export interface TabItem<Id extends string> {
  id: Id;
  /** The tab's text. */
  label: ReactNode;
  /** Draws `label` in the AI colour while the tab is selected (the `✦ Question` tab). */
  mark?: boolean;
  /** After `label`, outside the `mark` colour (the thread count). */
  suffix?: ReactNode;
  /** `aria-disabled`: looks dimmed, a click does nothing, arrow keys skip it. Still focusable by Tab
   * when it is the selected one. */
  disabled?: boolean;
  title?: string;
  lang?: string;
  /** The tab's own DOM id, for a panel's `aria-labelledby`. */
  tabId?: string;
  /** The panel's DOM id (`aria-controls`). */
  controls?: string;
  /** For Storybook only: forces the hover / focus look (docs/design.md §46). */
  'data-preview-state'?: 'hover' | 'focus';
}

interface Props<Id extends string> {
  items: readonly TabItem<Id>[];
  /** The selected tab. */
  value: Id;
  onChange: (id: Id) => void;
  /** `md`: 13px (the consent screen); `sm`: 12px (a card's heading). */
  size?: TabsSize;
  /** Draws a 1px rule under the row. */
  rule?: boolean;
  'aria-label'?: string;
  /** Keeps the focus where it was on a mouse press (a textarea's, say). */
  keepFocus?: boolean;
  /** Only for the outer placement (margin, padding); never overrides the tabs' look (docs/design.md §46). */
  className?: string;
}

/**
 * The shared tab row (docs/design.md §41 「タブの見た目」, §53). `role="tablist"` with `role="tab"`
 * buttons; the selected tab alone is in the Tab order (roving tabindex). ←/→ move to the previous /
 * next tab and wrap round at the ends, Home / End to the first / last; the moved-to tab is selected
 * (`onChange`) and focused ("selection follows focus"); if the caller refuses the move, the focus stays on
 * the tab that is selected (#1024), and if the focus has left the row by then it is not pulled back.
 * Disabled tabs are skipped. The panel is the caller's: it gets `role="tabpanel"` and the `tabId` / `controls` ids.
 */
export function Tabs<Id extends string>({
  items,
  value,
  onChange,
  size = 'md',
  rule = false,
  keepFocus = false,
  className,
  ...rest
}: Props<Id>) {
  const listRef = useRef<HTMLDivElement>(null);

  function onKeyDown(e: KeyboardEvent) {
    const n = items.length;
    const from = items.findIndex((it) => it.id === value);
    let step = 0;
    let to = -1;
    if (e.key === 'ArrowRight') step = 1;
    else if (e.key === 'ArrowLeft') step = -1;
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = n - 1;
    else return;
    e.preventDefault();
    if (step !== 0) {
      to = from === -1 ? (step > 0 ? -1 : 0) : from;
      for (let i = 0; i < n; i++) {
        to = (to + step + n) % n;
        if (!items[to]!.disabled) break;
      }
    } else if (items[to]?.disabled) {
      const dir = to === 0 ? 1 : -1;
      while (items[to]?.disabled) to += dir;
    }
    const item = items[to];
    if (!item || item.disabled || to === from) return;
    // Settle the caller's answer first: it may refuse the move (CardTabs, #1024), so the focus goes to the
    // tab that is selected afterwards, not to the one asked for. Skipped when the focus has already left
    // the row (a draft's textarea takes it when the tab is chosen).
    flushSync(() => onChange(item.id));
    const list = listRef.current;
    if (list?.contains(document.activeElement)) {
      list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    }
  }

  // With no selected tab, the first enabled one takes the Tab stop.
  const stop = items.some((it) => it.id === value) ? value : items.find((it) => !it.disabled)?.id;
  return (
    <div
      ref={listRef}
      className={className ? `${styles.tabs} ${className}` : styles.tabs}
      role="tablist"
      data-size={size}
      data-rule={rule ? 'true' : undefined}
      aria-label={rest['aria-label']}
      onKeyDown={onKeyDown}
    >
      {items.map((it) => {
        const selected = it.id === value;
        return (
          <button
            key={it.id}
            id={it.tabId}
            type="button"
            role="tab"
            lang={it.lang}
            title={it.title}
            aria-selected={selected}
            aria-controls={it.controls}
            aria-disabled={it.disabled ? true : undefined}
            tabIndex={it.id === stop ? 0 : -1}
            className={styles.tab}
            data-selected={selected ? 'true' : undefined}
            data-preview-state={it['data-preview-state']}
            onMouseDown={keepFocus ? (e) => e.preventDefault() : undefined}
            onClick={() => !it.disabled && onChange(it.id)}
          >
            <span className={it.mark ? styles.mark : undefined}>{it.label}</span>
            {it.suffix}
          </button>
        );
      })}
    </div>
  );
}

/**
 * What stands in for a lone tab (`✦ Question` where it is the only kind): the selected tab's look in a
 * row of its own, but a label, not a `tab`.
 */
export function TabsLabel({
  size = 'sm',
  rule = false,
  mark = false,
  className,
  children,
}: {
  size?: TabsSize;
  rule?: boolean;
  mark?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={className ? `${styles.tabs} ${className}` : styles.tabs}
      data-size={size}
      data-rule={rule ? 'true' : undefined}
    >
      <span className={`${styles.tab} ${styles.label}`} data-selected="true">
        <span className={mark ? styles.mark : undefined}>{children}</span>
      </span>
    </div>
  );
}

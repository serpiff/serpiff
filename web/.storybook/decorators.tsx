import type { Decorator } from '@storybook/react-vite';

import { SearchCurrentNavContext, SearchResultsContext } from '../src/components/Search/searchContextValue';
import { EMPTY_SEARCH, EMPTY_SEARCH_NAV } from './fixtures';

// Boxes shared by the stories (docs/design.md §26): they stand in for the part
// of the app a component sits in, so a story is judged against the same parent.

/** A closed, empty search: for the components that call `useSearchContext()` (it throws outside a provider). */
export const withEmptySearch: Decorator = (Story) => (
  <SearchResultsContext.Provider value={EMPTY_SEARCH}>
    <Story />
  </SearchResultsContext.Provider>
);

/** A sidebar column of the given size: a panel-coloured, bordered flex column. */
export function inSidebar(width: number, height: number): Decorator {
  return (Story) => (
    <div
      style={{
        width,
        height,
        margin: 16,
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--panel-bg)',
        border: '1px solid var(--border)',
        color: 'var(--text)',
      }}
    >
      <Story />
    </div>
  );
}

/**
 * The header bar's right end, for the chips whose list is placed by
 * `usePopoverPlacement` (`position: fixed`, under the chip): a right-aligned
 * row with room below for the list.
 */
export function inHeaderRow(width: number, height: number): Decorator {
  return (Story) => (
    <div style={{ width, height, margin: 16, color: 'var(--text)' }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'flex-end',
          padding: '8px 12px',
          background: 'var(--panel-bg)',
          border: '1px solid var(--border)',
        }}
      >
        <Story />
      </div>
    </div>
  );
}

/**
 * The footer's right end (docs/design.md §38), for the chips whose list is placed by
 * `usePopoverPlacement`: a 26px right-aligned bar pinned to the bottom of the viewport, so the list
 * opens upward (`placePopover` opens above when there is under 160px below).
 */
export const inFooterRow: Decorator = (Story) => (
  <div
    style={{
      position: 'fixed',
      left: 0,
      right: 0,
      bottom: 0,
      height: 26,
      boxSizing: 'border-box',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'flex-end',
      gap: 8,
      padding: '0 14px',
      background: 'var(--panel-bg)',
      borderTop: '1px solid var(--border)',
      color: 'var(--text-muted)',
      fontSize: 11,
    }}
  >
    <Story />
  </div>
);

/**
 * The footer (`Footer`) pinned to the bottom of the viewport, as the app's `.footerSlot` places it:
 * the stories of what is in it ask for `layout: 'fullscreen'`.
 */
export const atWindowBottom: Decorator = (Story) => (
  <div style={{ position: 'fixed', left: 0, right: 0, bottom: 0, color: 'var(--text)' }}>
    <Story />
  </div>
);

/**
 * One row of the footer's "⚠ N" list (its popover is `position: fixed` too), in
 * a card the size of that list (`NoticesOverflowChip.module.css`'s `.popover`:
 * 320px wide, 12px padding).
 */
export const inNoticeList: Decorator = (Story) => (
  <div style={{ width: 400, height: 520, margin: 16, color: 'var(--text)' }}>
    <div style={{ width: 320, boxSizing: 'border-box', background: 'var(--panel-bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 12 }}>
      <Story />
    </div>
  </div>
);

/**
 * The header bar measures its own width to decide which buttons move into the
 * "…" menu (docs/design.md §7), so a story sets that width with
 * `parameters.width` (default 1100).
 */
export const inHeaderBarWidth: Decorator = (Story, { parameters }) => (
  <SearchResultsContext.Provider value={EMPTY_SEARCH}>
    <SearchCurrentNavContext.Provider value={EMPTY_SEARCH_NAV}>
      <div style={{ width: (parameters.width as number | undefined) ?? 1100, height: 360, margin: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    </SearchCurrentNavContext.Provider>
  </SearchResultsContext.Provider>
);

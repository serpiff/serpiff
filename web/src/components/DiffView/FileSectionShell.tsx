import { memo, useCallback } from 'react';
import type { CSSProperties } from 'react';

import type { FileEntry } from '../../api/types';
import { estimateDisplayedRows } from '../../lib/estimateRows';
import { fileDomId } from '../../lib/domId';
import { ESTIMATED_HEIGHT_ATTR } from '../../lib/estimatedHeight';
import { ROW_HEIGHT } from './SplitDiff';
import sectionStyles from './FileDiffSection.module.css';
import styles from './FileSectionShell.module.css';

/** The CSS variable `DiffView` sets on its content wrapper to a real file header's measured height; the shell's header band reads it. */
export const SHELL_HEADER_HEIGHT_VAR = '--shell-header-height';
/** Used until a real header has been measured (`FALLBACK_HEADER_HEIGHT_PX`, kept as a literal here: it is in the CSS). */
const SHELL_HEADER_FALLBACK_PX = 40;
/** `.section`'s top and bottom border. */
const SECTION_BORDER_PX = 2;

interface Props {
  entry: FileEntry;
  layout: Parameters<typeof estimateDisplayedRows>[1];
  /** Hands the element to `DiffView`'s one shared IntersectionObserver; the returned function takes it back out. Stable. */
  observe: (el: HTMLDivElement) => () => void;
  /** The last card's measuring ref (`DiffView`'s `setLastCardEl`): the band is the first child, like a real header. */
  sectionRef?: (el: HTMLDivElement | null) => void;
}

/**
 * docs/design.md §105: what is drawn for a file that has never been near the viewport and is not selected, in place
 * of `FileDiffSection`. No store or query subscription (one `useCallback` for its ref) and a few DOM nodes (the section, a header-height band with the path), but the same id
 * and the height the section would have while its diff is not loaded: the header, plus the placeholder's estimate
 * (`FileDiffBody`'s `estimateDisplayedRows(...) * ROW_HEIGHT`; nothing when the file is collapsed).
 */
export const FileSectionShell = memo(function FileSectionShell({ entry, layout, observe, sectionRef }: Props) {
  const bodyPx = entry.collapsed ? 0 : estimateDisplayedRows(entry, layout) * ROW_HEIGHT;
  // A ref with a cleanup: the element leaves the observer when the shell goes (made real, another key, hidden). Stable, so
  // a re-render of the shell does not unobserve and observe again (which would send the observer's first notification again).
  const ref = useCallback(
    (el: HTMLDivElement | null) => {
      if (!el) return;
      const stopObserving = observe(el);
      sectionRef?.(el);
      return () => {
        stopObserving();
        sectionRef?.(null);
      };
    },
    [observe, sectionRef],
  );
  return (
    <div
      id={fileDomId(entry.path)}
      className={`${sectionStyles.section} ${styles.shell}`}
      data-shell-path={entry.path}
      {...{ [ESTIMATED_HEIGHT_ATTR]: '' }}
      style={
        { height: `calc(${SECTION_BORDER_PX}px + var(${SHELL_HEADER_HEIGHT_VAR}, ${SHELL_HEADER_FALLBACK_PX}px) + ${bodyPx}px)` } as CSSProperties
      }
      ref={ref}
    >
      <div className={styles.band}>{entry.path}</div>
    </div>
  );
});

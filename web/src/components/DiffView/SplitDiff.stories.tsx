import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import type { DeclEntry } from '../../api/types';
import { rowColumns } from '../../lib/diffColumns';
import type { CallDot, ChangedCallDot } from '../../lib/callMarks';
import { FoldedRow, GapRow, TokenizedText } from './SplitDiff';
import styles from './SplitDiff.module.css';

// The one-line rows of a raw diff (docs/design.md §7, Issue #205): a folded
// hunk gap (`GapRow`) and a collapsed declaration (`FoldedRow`). Each keeps one
// line at its fixed height; a long Markdown heading / declaration name is cut
// with an ellipsis first while the "⋯ N lines hidden" text, the "N matches"
// badge and `DeclControls` stay. `SplitDiff` itself needs the API and the
// virtualizer, so it is not a story (§26).
function entry(over: Partial<DeclEntry>): DeclEntry {
  return {
    key: 'k',
    kind: 'section',
    name: 'Options',
    status: 'unchanged',
    segments: [],
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    ...over,
  } as unknown as DeclEntry;
}

const meta = {
  title: 'DiffView/SplitDiff rows',
  decorators: [
    (Story, ctx) => (
      <div
        className={styles.grid}
        style={{ width: ctx.parameters.width ?? 900, position: 'relative', color: 'var(--text)', border: '1px solid var(--border)' }}
      >
        <Story />
      </div>
    ),
  ],
} satisfies Meta;

export default meta;

const LONG_HEADING = '## A very long section heading that keeps going well past the width of the pane';

type GapStory = StoryObj<typeof GapRow>;
const gapArgs = {
  gap: { start: 10, end: 52 },
  anchorCount: undefined,
  columns: rowColumns(true),
  style: {},
  onExpand: fn(),
  matchCount: 0,
};
const gapRender: GapStory['render'] = (a) => <GapRow {...a} />;

export const GapPlain: GapStory = { render: gapRender, args: gapArgs };
/** A YAML gap: the path of the first line after it at the left edge; the count and buttons stay centred. */
export const GapYamlPath: GapStory = {
  render: gapRender,
  args: { ...gapArgs, outlinePath: 'spec.template.spec.containers[0]', matchCount: 2 },
};
/** A gap in a file with declaration units: the name of the declaration folded into the gap (Issue #1031). */
export const GapDeclName: GapStory = {
  render: gapRender,
  args: { ...gapArgs, outlinePath: 'method Server.handleRequest', matchCount: 2 },
};
/** Narrow pane: the YAML path is cut from its end (`…`) so the keys nearest the root stay; the centred block does not shrink. */
export const GapYamlPathNarrow: GapStory = {
  render: gapRender,
  args: { ...gapArgs, outlinePath: 'spec.template.spec.containers[0].livenessProbe.httpGet', matchCount: 2 },
  parameters: { width: 420 },
};
/** A gap inside a since-viewed range: the span covers base-only rows, so the count is the rows it really hides (Issue #1200). */
export const GapSinceViewed: GapStory = { render: gapRender, args: { ...gapArgs, hiddenLines: 38 } };
export const GapWithDeclarations: GapStory = { render: gapRender, args: { ...gapArgs, anchorCount: 5, matchCount: 3 } };
export const GapLongHeading: GapStory = {
  render: gapRender,
  args: { ...gapArgs, heading: { entry: entry({}), text: LONG_HEADING, onToggleViewed: fn() }, matchCount: 12 },
};
/** Narrow pane: the heading is ellipsized first and the count and badge remain. */
export const GapLongHeadingNarrow: GapStory = { ...GapLongHeading, parameters: { width: 420 } };
/** A modified section: `DeclControls` floats at the right, and "Expand all" keeps clear of it. */
export const GapModifiedHeadingNarrow: GapStory = {
  render: gapRender,
  args: { ...gapArgs, heading: { entry: entry({ status: 'modified' }), text: LONG_HEADING, onToggleViewed: fn() }, matchCount: 12 },
  parameters: { width: 420 },
};

type FoldedStory = StoryObj<typeof FoldedRow>;
const foldedArgs = {
  entry: entry({ kind: 'func', name: 'parseConfigurationFile', status: 'modified' }),
  path: 'src/config.ts',
  style: {},
  hiddenLines: 30,
  onToggle: fn(),
  onToggleViewed: fn(),
};
const LONG_NAME = 'parseConfigurationFileWithAnExtremelyLongNameThatNeverEnds';

export const FoldedPlain: FoldedStory = { render: (a) => <FoldedRow {...a} />, args: foldedArgs };
export const FoldedLongName: FoldedStory = { ...FoldedPlain, args: { ...foldedArgs, label: `function ${LONG_NAME}`, matchCount: 2 } };
export const FoldedLongNameNarrow: FoldedStory = { ...FoldedLongName, parameters: { width: 360 } };
export const FoldedWithMatches: FoldedStory = { ...FoldedPlain, args: { ...foldedArgs, matchCount: 7 } };
/** A unit with no rows: no "N lines hidden" and no ▸. */
export const FoldedNoRows: FoldedStory = { ...FoldedPlain, args: { ...foldedArgs, hiddenLines: undefined } };

/** The identifier a click is waiting on (docs/design.md §10 "待っている間の印"): a dotted underline in
 * `--accent` that flows along the word (still dots under `prefers-reduced-motion`). The store's mark
 * puts the same `pending` range into a line's matches (`lib/usePendingMark.ts`). */
export const PendingMarkOnIdentifier: StoryObj = {
  render: () => (
    <div className={styles.text} style={{ padding: '4px 8px' }}>
      <TokenizedText text="const あい = lookupDefinition(token)" tokens={undefined} matches={[{ start: 11, end: 27, current: false, pending: true }]} />
    </div>
  ),
};

const MARK_TEXT = 'const a = lookup(token) + parse(x) + render(y) + draw(z)';
const markAfter = (name: string, text: string) => text.indexOf(name) + name.length;
const MARK_DOTS: CallDot[] = [
  { at: markAfter('lookup', MARK_TEXT), status: 'added', viewed: false, changedSinceViewed: false },
  { at: markAfter('parse', MARK_TEXT), status: 'modified', viewed: true, changedSinceViewed: false },
  { at: markAfter('render', MARK_TEXT), status: 'added', viewed: true, changedSinceViewed: true },
];
/** A call through an interface (docs/design.md §72): the dot sums up the implementations; the tooltip lists the counts. */
const IFACE_TEXT = 'const c = store.save(item)';
const IFACE_DOTS: ChangedCallDot[] = [
  {
    at: markAfter('save', IFACE_TEXT),
    status: 'modified',
    viewed: false,
    changedSinceViewed: false,
    implementations: { changed: 3, notViewed: 1, changedSinceViewed: 1 },
  },
];
/** The aggregate dot in the other colours: all Viewed (green), and changed since viewed (`!`). */
const IFACE_VIEWED_DOTS: ChangedCallDot[] = [{ ...IFACE_DOTS[0], viewed: true, implementations: { changed: 2, notViewed: 0, changedSinceViewed: 0 } }];
const IFACE_CHANGED_DOTS: ChangedCallDot[] = [{ ...IFACE_DOTS[0], viewed: true, changedSinceViewed: true, implementations: { changed: 2, notViewed: 0, changedSinceViewed: 1 } }];

/** The dot after a call to a declaration this PR added or changed (docs/design.md §72, `lib/callMarks.ts`):
 * not viewed (grey ✓), viewed (green ✓), changed since viewed (ochre `!`). Hover shows the title. The
 * second line has a multibyte name and a search mark over the same name (the dot follows the mark). */
export const CallMarkDots: StoryObj = {
  render: () => {
    const second = 'const b = あいう(token)';
    return (
      <div className={`${styles.text} ${styles.textRight}`} style={{ padding: '4px 8px' }}>
        <div>
          <TokenizedText text={MARK_TEXT} tokens={undefined} dots={MARK_DOTS} />
        </div>
        <div>
          <TokenizedText text={IFACE_TEXT} tokens={undefined} dots={IFACE_DOTS} />
        </div>
        <div>
          <TokenizedText text={IFACE_TEXT} tokens={undefined} dots={IFACE_VIEWED_DOTS} />
        </div>
        <div>
          <TokenizedText text={IFACE_TEXT} tokens={undefined} dots={IFACE_CHANGED_DOTS} />
        </div>
        <div>
          <TokenizedText
            text={second}
            tokens={undefined}
            matches={[{ start: second.indexOf('あいう'), end: markAfter('あいう', second), current: false }]}
            dots={[{ at: markAfter('あいう', second), status: 'added', viewed: false, changedSinceViewed: false }]}
          />
        </div>
      </div>
    );
  },
};

/** A call to a declaration that is not changed (Issue #1367, docs/design.md §72 「変わっていない呼び先の二重丸」): a double
 * circle (◎) of the same outer size as the dot. All of them are in the info colour (Issue #1487); the tooltip tells them
 * apart. In order: outside the diff, unchanged in the diff, through an interface with no changed implementation (a
 * fainter double circle stacked behind, like the filled dot), and the same with the interface outside the diff. Next to a changed dot. Hover shows the title. */
const RING_DOTS: CallDot[] = [
  { at: markAfter('lookup', MARK_TEXT), ring: 'outside' },
  { at: markAfter('parse', MARK_TEXT), ring: 'unchanged' },
  { at: markAfter('render', MARK_TEXT), ring: 'noImplementations' },
  { at: markAfter('draw', MARK_TEXT), ring: 'noImplementations', targetOutside: true },
];
export const CallMarkRings: StoryObj = {
  render: () => (
    <div className={`${styles.text} ${styles.textRight}`} style={{ padding: '4px 8px' }}>
      <div>
        <TokenizedText text={MARK_TEXT} tokens={undefined} dots={RING_DOTS} />
      </div>
      <div>
        <TokenizedText text={MARK_TEXT} tokens={undefined} dots={[MARK_DOTS[0], RING_DOTS[1], MARK_DOTS[2]]} />
      </div>
    </div>
  ),
};

/** The rings on an added row (Split, right side), against the row's colour (colour-vision palettes, Light / Dark). */
export const CallMarkRingsOnAddedRow: StoryObj = {
  render: () => (
    <div className={styles.rowAdded}>
      <div className={`${styles.text} ${styles.textRight}`} style={{ padding: '4px 8px' }}>
        <TokenizedText text={MARK_TEXT} tokens={undefined} dots={RING_DOTS} />
      </div>
    </div>
  ),
};

/** On the background of an added row (Split, right side), where the dots are read against the colour of the
 * row: check each colour-vision palette in Light / Dark (docs/design.md §2 「色覚への配慮」). */
export const CallMarkDotsOnAddedRow: StoryObj = {
  render: () => (
    <div className={styles.rowAdded}>
      <div className={`${styles.text} ${styles.textRight}`} style={{ padding: '4px 8px' }}>
        <TokenizedText text={MARK_TEXT} tokens={undefined} dots={MARK_DOTS} />
      </div>
    </div>
  ),
};

/** A Unified `+` line. */
export const CallMarkDotsUnifiedAdded: StoryObj = {
  render: () => (
    <div className={styles.unifiedAdded}>
      <div className={styles.text} style={{ padding: '4px 8px' }}>
        <TokenizedText text={MARK_TEXT} tokens={undefined} dots={MARK_DOTS} />
      </div>
    </div>
  ),
};

/** A dot at the right end of a changed range of the line (the inline diff): it goes after the range, outside
 * the tinted, underlined background. */
export const CallMarkDotsWithInlineRange: StoryObj = {
  render: () => (
    <div className={styles.rowAdded}>
      <div className={`${styles.text} ${styles.textRight}`} style={{ padding: '4px 8px' }}>
        <TokenizedText
          text={MARK_TEXT}
          tokens={undefined}
          inline={{
            ranges: [{ start: MARK_TEXT.indexOf('lookup'), end: markAfter('lookup', MARK_TEXT) }, { start: MARK_TEXT.indexOf('parse'), end: MARK_TEXT.length }],
            className: styles.inlineAdded,
            lineClassName: styles.inlineAddedLine,
          }}
          dots={MARK_DOTS}
        />
      </div>
    </div>
  ),
};

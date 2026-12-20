import type { Meta, StoryObj } from '@storybook/react-vite';

import type { DiffRow } from '../../api/types';
import { rowColumns, unifiedRowColumns } from '../../lib/diffColumns';
import { splitSign, unifiedSign } from '../../lib/diffSigns';
import { unifyRowLines } from '../../lib/unified';
import { SignCell } from './SignCell';
import { rowClassName, unifiedRowClassName } from './rowStyle';
import { rowInlineDiff } from '../../lib/rowInlineDiff';
import styles from './SplitDiff.module.css';

// The sign column of a raw diff (docs/design.md §2 "色覚への配慮" "記号"): the
// real row classes, columns and `SignCell`, drawn from a few rows by hand —
// `SplitDiff` itself needs the API and the virtualizer, so it isn't a story
// (§26). A modified row with a similar pair, an added row, a removed row, a
// whitespace row and a context row.
const ROWS: DiffRow[] = [
  { kind: 'context', left: { number: 10, text: 'func total(items []Item) int {' }, right: { number: 10, text: 'func total(items []Item) int {' } },
  { kind: 'modified', left: { number: 11, text: '\tsum := 0' }, right: { number: 11, text: '\tsum := int64(0)' } },
  { kind: 'removed', left: { number: 12, text: '\t// legacy rounding' }, right: null },
  { kind: 'added', left: null, right: { number: 12, text: '\t// round half up, like the invoice' } },
  { kind: 'whitespace', left: { number: 13, text: '  for _, it := range items {' }, right: { number: 13, text: '\tfor _, it := range items {' } },
  { kind: 'context', left: { number: 14, text: '\t\tsum += it.Price' }, right: { number: 14, text: '\t\tsum += it.Price' } },
];

function Grid({ unified, signs }: { unified: boolean; signs: boolean }) {
  const columns = unified ? unifiedRowColumns(signs) : rowColumns(signs);
  return (
    <div className={styles.grid} style={{ width: unified ? 560 : 900, color: 'var(--text)', border: '1px solid var(--border)' }}>
      {unified
        ? unifyRowLines(ROWS).map((l, i) => {
            const row = ROWS[l.index]!;
            const line = l.side === 'left' ? row.left : row.right;
            // As `UnifiedLineCells`: a whitespace line's number cells keep Split's colours.
            const ws = l.side === 'both' && row.kind === 'whitespace';
            return (
              <div
                key={i}
                className={`${styles.row} ${unifiedRowClassName(row.kind, l.side, l.side !== 'both' && rowInlineDiff(row) !== null)}`}
                style={{ gridTemplateColumns: columns }}
              >
                <div className={styles.gutter} />
                <div className={`${styles.num}${ws ? ` ${styles.unifiedWsBase}` : ''}`}>{l.side !== 'right' ? row.left?.number : ''}</div>
                <div className={`${styles.num}${ws ? ` ${styles.unifiedWsHead}` : ''}`}>{l.side !== 'left' ? row.right?.number : ''}</div>
                {signs && <SignCell sign={unifiedSign(l.side)} side="unified" />}
                <div className={styles.text}>{line?.text}</div>
              </div>
            );
          })
        : ROWS.map((row, i) => {
            const inline = rowInlineDiff(row) !== null;
            return (
              <div key={i} className={`${styles.row} ${rowClassName(row.kind, inline)}`} style={{ gridTemplateColumns: columns }}>
                <div className={styles.gutter} />
                <div className={`${styles.num} ${styles.numLeft}`}>{row.left?.number}</div>
                {signs && <SignCell sign={splitSign(row.kind, 'left', row.left !== null)} side="left" />}
                <div className={`${styles.text} ${styles.textLeft}${row.left ? '' : ` ${styles.emptyHalf}`}`}>{row.left?.text}</div>
                <div className={`${styles.num} ${styles.numRight}`}>{row.right?.number}</div>
                {signs && <SignCell sign={splitSign(row.kind, 'right', row.right !== null)} side="right" />}
                <div className={`${styles.text} ${styles.textRight}${row.right ? '' : ` ${styles.emptyHalf}`}`}>{row.right?.text}</div>
              </div>
            );
          })}
    </div>
  );
}

const meta = {
  title: 'DiffView/SignCell',
  component: Grid,
  args: { unified: false, signs: true },
  decorators: [(Story) => <div style={{ margin: 16 }}><Story /></div>],
} satisfies Meta<typeof Grid>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Split: `-` on the removed side and `+` on the added side of a changed row; context, whitespace and an empty half stay blank. */
export const Split: Story = {};
export const Unified: Story = { args: { unified: true } };
/** "Show +/− signs" off: the column is gone. */
export const SplitNoSigns: Story = { args: { signs: false } };
export const UnifiedNoSigns: Story = { args: { unified: true, signs: false } };

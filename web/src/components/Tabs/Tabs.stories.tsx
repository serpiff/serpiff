import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';

import { Tabs, TabsLabel } from './Tabs';
import type { TabItem, TabsSize } from './Tabs';
import styles from './Tabs.stories.module.css';

const meta = {
  title: 'Components/Tabs',
  component: Tabs,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Tabs>;

export default meta;
type Story = StoryObj<typeof meta>;

type Id = 'a' | 'b';
const SIZES: TabsSize[] = ['md', 'sm'];

/** The second tab's state; `mark` selects it. hover / focus come through `data-preview-state`. */
type State = 'default' | 'hover' | 'focus' | 'mark' | 'disabled';
const STATES: State[] = ['default', 'hover', 'focus', 'mark', 'disabled'];

function Sample({ size, state }: { size: TabsSize; state: State }) {
  const [value, setValue] = useState<Id>(state === 'mark' ? 'b' : 'a');
  const items: TabItem<Id>[] = [
    {
      id: 'a',
      label: 'Comments',
      suffix: size === 'sm' ? <span> 2</span> : undefined,
    },
    {
      id: 'b',
      label: '✦ Questions',
      mark: state === 'mark',
      disabled: state === 'disabled',
      'data-preview-state': state === 'hover' || state === 'focus' ? state : undefined,
    },
  ];
  return (
    <div className={styles[size]}>
      <Tabs
        size={size}
        rule={size === 'sm'}
        items={items}
        value={value}
        onChange={setValue}
        aria-label={`${size} ${state}`}
      />
    </div>
  );
}

/** Rows are sizes, columns are states; and the label that stands in for a lone tab. */
export const All: Story = {
  args: { items: [], value: '', onChange: () => {} },
  render: () => (
    <div className={styles.page}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th />
            {STATES.map((s) => (
              <th key={s}>{s}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {SIZES.map((size) => (
            <tr key={size}>
              <th>{size}</th>
              {STATES.map((s) => (
                <td key={s}>
                  <Sample size={size} state={s} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className={styles.sub}>TabsLabel (a lone Question)</p>
      <div className={styles.sm}>
        <TabsLabel mark rule>
          ✦ Question
        </TabsLabel>
      </div>
    </div>
  ),
};

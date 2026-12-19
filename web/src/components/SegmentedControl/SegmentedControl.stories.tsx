import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';

import { SegmentedControl } from './SegmentedControl';
import type { SegmentedOption } from './SegmentedControl';
import styles from './SegmentedControl.stories.module.css';

const meta = {
  title: 'Components/SegmentedControl',
  component: SegmentedControl,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof SegmentedControl>;

export default meta;
type Story = StoryObj<typeof meta>;

type Value = 'system' | 'light' | 'dark';
/** The third segment's state; hover / focus come through `data-preview-state`. */
type State = 'default' | 'hover' | 'focus' | 'selected' | 'selected + hover' | 'selected + focus';
const STATES: State[] = ['default', 'hover', 'focus', 'selected', 'selected + hover', 'selected + focus'];

function Sample({ state, stretch }: { state: State; stretch: boolean }) {
  const [value, setValue] = useState<Value>(state.startsWith('selected') ? 'dark' : 'system');
  const preview = state.endsWith('hover') ? 'hover' : state.endsWith('focus') ? 'focus' : undefined;
  const options: SegmentedOption<Value>[] = [
    { value: 'system', label: 'System' },
    { value: 'light', label: 'Light' },
    { value: 'dark', label: 'Dark', 'data-preview-state': preview },
  ];
  return (
    <div className={stretch ? styles.wide : undefined}>
      <SegmentedControl stretch={stretch} aria-label={state} options={options} value={value} onChange={setValue} />
    </div>
  );
}

/** Rows are states (the third segment shows them); columns are as wide as the labels / stretched. */
export const All: Story = {
  args: { options: [], value: '', onChange: () => {} },
  render: () => (
    <div className={styles.page}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th />
            <th>inline</th>
            <th>stretch (240px)</th>
          </tr>
        </thead>
        <tbody>
          {STATES.map((s) => (
            <tr key={s}>
              <th>{s}</th>
              <td>
                <Sample state={s} stretch={false} />
              </td>
              <td>
                <Sample state={s} stretch />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ),
};

import type { Meta, StoryObj } from '@storybook/react-vite';

import { Badge } from './Badge';
import type { BadgeTone } from './Badge';
import styles from './Badge.stories.module.css';

const meta = {
  title: 'Components/Badge',
  component: Badge,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Badge>;

export default meta;
type Story = StoryObj<typeof meta>;

const TONES: BadgeTone[] = ['accent', 'changed', 'danger', 'faint', 'muted'];

/** Rows are looks (outline by tone, then soft), columns are normal / mono; then a long label in a narrow row. */
export const All: Story = {
  args: { look: 'soft', children: 'base' },
  render: () => (
    <div className={styles.page}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th />
            <th>normal</th>
            <th>mono</th>
          </tr>
        </thead>
        <tbody>
          {TONES.map((tone) => (
            <tr key={tone}>
              <th>outline / {tone}</th>
              <td>
                <Badge look="outline" tone={tone}>
                  Pending
                </Badge>
              </td>
              <td>
                <Badge look="outline" tone={tone} mono>
                  L12
                </Badge>
              </td>
            </tr>
          ))}
          <tr>
            <th>soft</th>
            <td>
              <Badge look="soft">Reply</Badge>
            </td>
            <td>
              <Badge look="soft" mono>
                base
              </Badge>
            </td>
          </tr>
        </tbody>
      </table>
      <p className={styles.sub}>A long label (no wrap, no shrink)</p>
      <div className={`${styles.row} ${styles.narrow}`}>
        <Badge look="outline" tone="changed">
          Contains a link and more
        </Badge>
      </div>
    </div>
  ),
};

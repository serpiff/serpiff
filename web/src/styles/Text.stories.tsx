import type { Meta, StoryObj } from '@storybook/react-vite';

import styles from './Text.stories.module.css';

// design.md §53: the sentence classes live in `text.module.css` and are composed into each module.
// This story renders them through a thin wrapper module that composes them the same way.
const meta = {
  title: 'Tokens/Text',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

const TONES = ['muted', 'faint', 'danger', 'warn'] as const;
const SIZES = ['sm', 'md', 'lg'] as const;
const PX = { sm: '11px', md: '12px', lg: '13px' } as const;

/** Rows are tones, columns are sizes. */
export const All: Story = {
  render: () => (
    <div className={styles.page}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th />
            {SIZES.map((s) => (
              <th key={s}>
                {s} ({PX[s]})
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {TONES.map((t) => (
            <tr key={t}>
              <th>{t}</th>
              {SIZES.map((s) => (
                <td key={s}>
                  <span className={`${styles[t]} ${styles[s]}`}>The quick brown fox / 日本語の文</span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ),
};

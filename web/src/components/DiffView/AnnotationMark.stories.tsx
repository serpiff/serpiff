import type { Meta, StoryObj } from '@storybook/react-vite';

import type { CheckAnnotation, CheckAnnotationLevel } from '../../api/types';
import { checkAnnotation } from '../../../.storybook/fixtures';
import { AnnotationMark } from './AnnotationMark';

function levels(spec: Partial<Record<CheckAnnotationLevel, number>>): CheckAnnotation[] {
  return (['failure', 'warning', 'notice'] as const).flatMap((level) =>
    Array.from({ length: spec[level] ?? 0 }, () => checkAnnotation({ level })),
  );
}

const meta = {
  title: 'DiffView/AnnotationMark',
  component: AnnotationMark,
  args: { annotations: levels({ failure: 1, warning: 2 }) },
  argTypes: { annotations: { control: false } },
  decorators: [
    (Story) => (
      <div style={{ margin: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof AnnotationMark>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The heaviest level's mark and the total: `✕ 3` for 1 failure and 2 warnings (the title spells it out). */
export const FailureAndWarnings: Story = {};
export const WarningsOnly: Story = { args: { annotations: levels({ warning: 2, notice: 1 }) } };
export const NoticeOnly: Story = { args: { annotations: levels({ notice: 1 }) } };
/** Nothing draws for a file without annotations. */
export const None: Story = { args: { annotations: [] } };

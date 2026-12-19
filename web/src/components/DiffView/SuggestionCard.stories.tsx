import type { Meta, StoryObj } from '@storybook/react-vite';

import { keys } from '../../api/queries';
import { SESSION_INFO, SETTINGS, suggestion } from '../../../.storybook/fixtures';
import { SuggestionCard } from './SuggestionCard';

const meta = {
  title: 'DiffView/SuggestionCard',
  component: SuggestionCard,
  args: { sessionId: SESSION_INFO.id, suggestion: suggestion(1), canAccept: true, sideMark: undefined },
  argTypes: { sessionId: { control: false }, suggestion: { control: false } },
  parameters: { queryData: [[keys.settings(), SETTINGS]] },
  decorators: [
    (Story) => (
      <div style={{ width: 560, margin: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof SuggestionCard>;

export default meta;
type Story = StoryObj<typeof meta>;

/** On a pull request: Accept / Edit / Deny. */
export const Default: Story = {};
/** On a local branch nothing can be accepted or edited. */
export const CannotAccept: Story = { args: { canAccept: false } };
export const MultiLineRange: Story = { args: { suggestion: suggestion(2, { line: 24, start_line: 21 }) } };
export const BaseSide: Story = { args: { suggestion: suggestion(3, { side: 'left', line: 19 }), sideMark: 'base' } };
export const HeadSideMark: Story = { args: { sideMark: 'head' } };
export const ContainsLink: Story = { args: { suggestion: suggestion(4, { contains_link: true }) } };

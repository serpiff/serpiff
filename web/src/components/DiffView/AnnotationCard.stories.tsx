import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import { keys } from '../../api/queries';
import { withEmptySearch } from '../../../.storybook/decorators';
import {
  ANNOTATION_CUSTOM,
  ANNOTATION_FAILURE,
  ANNOTATION_NOTICE,
  ANNOTATION_WARNING,
  DIFF_ROWS,
  SESSION_INFO,
  SETTINGS,
  THREAD,
  checkAnnotation,
  suggestion,
} from '../../../.storybook/fixtures';
import { AnnotationCard } from './AnnotationCard';
import { SuggestionCard } from './SuggestionCard';
import { ThreadCard } from './ThreadCard';

const meta = {
  title: 'DiffView/AnnotationCard',
  component: AnnotationCard,
  args: { annotation: ANNOTATION_WARNING, sideMark: undefined },
  argTypes: { annotation: { control: false } },
  parameters: { queryData: [[keys.settings(), SETTINGS]] },
  decorators: [
    (Story) => (
      <div style={{ width: 560, margin: 16, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
    withEmptySearch,
  ],
} satisfies Meta<typeof AnnotationCard>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A warning over two lines (`lines 3–4` in the band, at the check's name). */
export const Warning: Story = {};
/** A failure with a column (`col 2`) and a folded Details. */
export const FailureWithDetails: Story = { args: { annotation: ANNOTATION_FAILURE } };
export const Notice: Story = { args: { annotation: ANNOTATION_NOTICE } };
/** No title: the band says the level's name. */
export const NoTitle: Story = { args: { annotation: ANNOTATION_CUSTOM } };
export const LongMessage: Story = {
  args: {
    annotation: checkAnnotation({
      level: 'failure',
      check_name: 'a-check-with-a-rather-long-name / and a matrix job / ubuntu-latest / node 22',
      title: 'Assertion failed in a test with a title long enough to wrap onto another line of the band',
      message:
        'expected: "the quick brown fox jumps over the lazy dog"\n     got: "the quick brown fox jumped over the lazy dog"\n\nA_VERY_LONG_UNBROKEN_TOKEN_THAT_HAS_TO_WRAP_BECAUSE_THERE_IS_NO_SPACE_TO_BREAK_AT_internal_probe_probe_go_line_6_column_2',
    }),
  },
};
/** A Unified card whose column alone doesn't tell its side carries the `head` chip. */
export const UnifiedSideMark: Story = { args: { annotation: ANNOTATION_FAILURE, sideMark: 'head' } };

/** One row's stack as `SplitDiff` draws it: thread, suggestion, then annotations (heaviest level first). */
export const AlongsideThreadAndSuggestion: Story = {
  render: () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <ThreadCard
        sessionId={SESSION_INFO.id}
        thread={THREAD}
        headMatches
        folded={false}
        onToggleFold={fn()}
        rows={DIFF_ROWS}
      />
      <SuggestionCard sessionId={SESSION_INFO.id} suggestion={suggestion(1)} canAccept />
      <AnnotationCard annotation={ANNOTATION_FAILURE} />
      <AnnotationCard annotation={ANNOTATION_WARNING} />
      <AnnotationCard annotation={ANNOTATION_NOTICE} />
    </div>
  ),
};

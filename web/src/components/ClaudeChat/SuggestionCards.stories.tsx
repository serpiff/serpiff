import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import type { Suggestion } from '../../lib/lookAround';
import { SuggestionCardsView, type SuggestionCardsViewProps } from './SuggestionCards';

// docs/design.md §84: the cards of a look around's suggestions. The text is the bot's own and is drawn as plain text.
const CARDS: Suggestion[] = [
  { title: '#1390 の CI の失敗を worker に直させる', why: 'flaky ではなく型のエラー', ask: 'Start a worker on #1390 and have it fix the type error in CI.' },
  { title: 'Reply to alice on #1388', why: 'She asked twice and nobody answered.\nShe is blocked on it.', ask: 'Draft a reply to alice on #1388.' },
  { title: '<b>not bold</b> title', why: '', ask: 'x' },
];

const base: SuggestionCardsViewProps = {
  cards: CARDS,
  isDismissed: () => false,
  dismissing: null,
  error: null,
  asked: null,
  confirming: null,
  actionable: true,
  onDismiss: fn(),
  onAsk: fn(),
  onConfirm: fn(),
  onCancel: fn(),
};

const meta = {
  title: 'ClaudeChat/SuggestionCards',
  decorators: [(Story) => <div style={{ width: 420, margin: 16, background: 'var(--bg)' }}><Story /></div>],
  render: (args) => <SuggestionCardsView {...args} />,
  args: base,
} satisfies Meta<SuggestionCardsViewProps>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Three suggestions: title, why, Dismiss and Ask. */
export const Open: Story = {
  play: async ({ canvasElement, args }) => {
    const first = within(within(canvasElement).getAllByRole('group', { name: CARDS[0].title })[0]);
    await userEvent.click(first.getByRole('button', { name: 'Ask' }));
    await expect(args.onAsk).toHaveBeenCalledWith({ index: 0, card: CARDS[0] });
  },
};

/** Dismissed (the server has it): the buttons are gone. */
export const Dismissed: Story = {
  args: { isDismissed: (c) => c === CARDS[1] },
};

/** The message box has text: Ask asks before replacing it. */
export const ConfirmReplace: Story = {
  args: { confirming: { index: 0, card: CARDS[0] } },
};

/** Put in the message box. */
export const Asked: Story = {
  args: { asked: { index: 0, card: CARDS[0] } },
};

/** Dismissing failed. */
export const DismissFailed: Story = {
  args: { error: { ref: { index: 0, card: CARDS[0] }, text: "Couldn't dismiss (HTTP 500)" } },
};

/** Without a bot's context (a story, a sub-agent's view) the cards are only shown. */
export const ReadOnly: Story = {
  args: { actionable: false },
};

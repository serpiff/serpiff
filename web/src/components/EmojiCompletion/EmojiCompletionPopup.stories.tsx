import { useEffect, useRef, useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';

import { useEmojiCompletion } from './useEmojiCompletion';

interface BoxProps {
  /** The text in the box; the caret starts at its end, so the list opens as if it had just been typed. */
  initial: string;
  width: number;
  /** Pinned to the window's bottom edge, so the list has no room below and opens above the `:`. */
  atBottom?: boolean;
}

/** A textarea wired to the completion like the app's input boxes, caret at the end of `initial`. */
function Box({ initial, width, atBottom = false }: BoxProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState(initial);
  const emoji = useEmojiCompletion(ref, value);
  useEffect(() => {
    const ta = ref.current;
    if (!ta) return;
    ta.setSelectionRange(initial.length, initial.length);
    ta.focus({ preventScroll: true }); // its focus handler reads the caret and opens the list
  }, [initial]);
  return (
    <div style={atBottom ? { position: 'fixed', left: 16, bottom: 16 } : undefined}>
      <textarea
        ref={ref}
        value={value}
        rows={4}
        aria-label="Comment"
        {...emoji.textareaProps}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          emoji.onKeyDown(e);
        }}
        style={{
          width,
          padding: 8,
          font: '13px/1.5 var(--font-sans)',
          color: 'var(--text)',
          background: 'var(--panel-bg)',
          border: '1px solid var(--border)',
          borderRadius: 6,
        }}
      />
      {emoji.popup}
    </div>
  );
}

// The dictionary is `preview.tsx`'s fixture (`EMOJI_DICTIONARY`).
// The candidates under the typed `:`: an emoji and `:name:` per row, the first one selected; Up / Down / Enter
// / Tab / Esc come from the textarea (`useEmojiCompletion`). The story types nothing: it opens with the caret
// right after the text, so the list is open on load.
const meta = {
  title: 'Components/EmojiCompletionPopup',
  component: Box,
  args: { initial: 'Shipped :tad', width: 360 },
  // `initial` seeds the box's state: a new one remounts it (and puts the caret at the end again).
  render: (args) => <Box key={args.initial} {...args} />,
  decorators: [
    (Story) => (
      <div style={{ height: 300, color: 'var(--text)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof Box>;

export default meta;
type Story = StoryObj<typeof meta>;

export const OneMatch: Story = {};
/** A bare `:` already lists the dictionary's first entries. */
export const ColonOnly: Story = { args: { initial: 'Nice :' } };
export const SeveralMatches: Story = { args: { initial: 'Looks good :smi' } };
/** Names that only contain the typed text are listed too (`smile_cat`, `smirk_cat`). */
export const SubstringMatches: Story = { args: { initial: 'Nice :cat' } };
/** The `:` is on the second line of a narrow box: the list follows it there. */
export const WrappedLine: Story = {
  args: { initial: 'This needs a closer look before we merge it, see the notes :bu', width: 220 },
};
/** Near the window's bottom edge `placePopover` flips the list above the line. */
export const OpensUpward: Story = {
  args: { initial: 'Shipped :tad', atBottom: true },
};

// Test only: a bare controlled textarea wired to `useEmojiCompletion` the way the real input boxes are, for
// `useEmojiCompletion.dom.test.ts`. `onKey` sees the keys the completion did not take.

import { useRef, useState } from 'react';

import { useEmojiCompletion } from './useEmojiCompletion';

export function EmojiCompletionTestHarness({
  onKey,
  show = true,
}: {
  onKey: (e: { key: string; ctrlKey: boolean; metaKey: boolean }) => void;
  /** `false`: the hook is mounted but the textarea is not (like a box that opens later). */
  show?: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState('');
  const emoji = useEmojiCompletion(ref, value);
  return (
    <>
      {show && (
        <textarea
          ref={ref}
          value={value}
          {...emoji.textareaProps}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (emoji.onKeyDown(e)) return;
            onKey(e);
          }}
        />
      )}
      {emoji.popup}
    </>
  );
}

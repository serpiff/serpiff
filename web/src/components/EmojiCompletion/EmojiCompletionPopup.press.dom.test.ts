// @vitest-environment happy-dom
//
// The emoji candidates are an attachment of their text box for outside-click receivers while shown
// (Issue #985, docs/design.md §48): `pressOrigin` maps a press on a candidate to the textarea.

import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { pressOrigin } from '../../lib/searchBar';
import { EmojiCompletionPopup } from './EmojiCompletionPopup';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
});

describe('EmojiCompletionPopup press attachment', () => {
  it('maps a press on a candidate to the textarea while shown, and not after it unmounts', async () => {
    const textarea = document.createElement('textarea');
    document.body.appendChild(textarea);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const textareaRef = createRef<HTMLTextAreaElement>() as { current: HTMLTextAreaElement | null };
    textareaRef.current = textarea;
    await act(async () => {
      root.render(
        createElement(EmojiCompletionPopup, {
          textareaRef,
          anchor: 0,
          value: ':tad',
          listboxId: 'lb',
          optionId: (i: number) => `opt-${i}`,
          candidates: [{ shortcode: 'tada', emoji: '🎉' }] as never,
          active: 0,
          onSelect: () => undefined,
        }),
      );
    });
    const option = document.getElementById('opt-0')!;
    expect(pressOrigin(option)).toBe(textarea);
    expect(pressOrigin(option.firstChild)).toBe(textarea);
    await act(async () => root.unmount());
    expect(pressOrigin(option)).toBe(option);
  });
});

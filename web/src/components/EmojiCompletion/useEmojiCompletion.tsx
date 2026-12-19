import { useCallback, useId, useMemo, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent, ReactElement, RefObject } from 'react';

import { loadEmojis, loadedEmojis } from '../../api/emojis';
import type { EmojiEntry } from '../../api/types';
import { findEmojiQuery, rankEmojis } from '../../lib/emojiCompletion';
import { EmojiCompletionPopup } from './EmojiCompletionPopup';

export interface EmojiCompletion {
  /**
   * Call first in the textarea's `onKeyDown`; when it returns `true` the key is taken (↑ ↓ Enter Tab Esc
   * while the candidates are open) and the handler must do nothing more.
   */
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  /** Spread onto the textarea (before its own props): the caret tracking and the ARIA attributes. */
  textareaProps: {
    onInput: (e: React.FormEvent<HTMLTextAreaElement>) => void;
    onSelect: (e: React.SyntheticEvent<HTMLTextAreaElement>) => void;
    onCompositionStart: () => void;
    onCompositionEnd: (e: React.CompositionEvent<HTMLTextAreaElement>) => void;
    onFocus: (e: FocusEvent<HTMLTextAreaElement>) => void;
    onBlur: () => void;
    'aria-autocomplete': 'list';
    'aria-controls': string | undefined;
    'aria-activedescendant': string | undefined;
    /** Present while the list is open: a dialog's own Esc handler reads it (`isEmojiCompletionOpen`). */
    'data-emoji-completion-open': '' | undefined;
  };
  /** Render next to the textarea; `null` while no candidates are open. */
  popup: ReactElement | null;
}

/**
 * Emoji shortcode completion for one textarea (docs/design.md §19 「絵文字ショートコード」「補完」). `value` is
 * the textarea's current text (a controlled component's state).
 *
 * The caret is read back from the textarea on `input` / `select` (React's `onSelect` follows every
 * selection change, keys, clicks and `setSelectionRange` alike) and again right before a key or a choice
 * is acted on; an Esc dismisses the `:` it was pressed at until that `:`'s query is gone (deleted down to
 * no longer a query, or the caret left it), and a blur closes the list. A choice goes in through
 * `execCommand('insertText')` so the browser's own undo history has it (⌘Z gives back `:smi`); where that
 * is unavailable it sets the value directly and dispatches a bubbling `input` event, which React turns into `onChange`
 * either way.
 */
export function useEmojiCompletion(textareaRef: RefObject<HTMLTextAreaElement | null>, value: string): EmojiCompletion {
  const id = useId();
  const listboxId = `${id}-emoji`;
  const optionId = useCallback((i: number) => `${id}-emoji-${i}`, [id]);

  const [fetched, setFetched] = useState<EmojiEntry[] | null>(null);
  // Re-read every render: another box may have loaded it meanwhile.
  const entries = fetched ?? loadedEmojis();
  // `null`: no usable caret (a range is selected, or an IME is composing).
  const [caret, setCaret] = useState<number | null>(0);
  // An IME conversion is going on (`compositionstart` .. `compositionend`).
  const composing = useRef(false);
  const [blurred, setBlurred] = useState(false);
  // The `:` position an Esc closed the list at.
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [selection, setSelection] = useState<{ name: string; index: number }>({ name: '', index: 0 });

  /** The first use of a box (focus or typing) fetches the dictionary; a failure is tried again on the next use. */
  function ensureLoaded() {
    if (entries) return;
    loadEmojis().then(setFetched, () => {});
  }

  const query = !blurred && entries && caret !== null ? findEmojiQuery(value, caret) : null;
  const queryName = query?.name ?? null;
  const candidates = useMemo(
    () => (entries && queryName !== null ? rankEmojis(entries, queryName) : []),
    [entries, queryName],
  );
  const open = query !== null && query.start !== dismissed && candidates.length > 0;
  const active = selection.name === queryName ? Math.min(selection.index, candidates.length - 1) : 0;

  /** Reads the caret back from the textarea (it moves without a re-render of ours). */
  function sync(ta: HTMLTextAreaElement) {
    setBlurred(false);
    // A range selection or an IME conversion offers nothing (`compositionend` looks again).
    if (composing.current || ta.selectionStart !== ta.selectionEnd) {
      setCaret(null);
      return;
    }
    const pos = ta.selectionStart;
    setCaret(pos);
    const q = findEmojiQuery(ta.value, pos);
    // Functional: an Esc handled in the same event (`onSelect` follows `keydown`) must not be undone by a stale value.
    setDismissed((d) => (q === null || q.start !== d ? null : d));
  }

  /** Whether the textarea's own caret is still at the end of the query the list was built for. */
  function isCurrent(ta: HTMLTextAreaElement): boolean {
    if (!query || ta.selectionStart !== ta.selectionEnd) return false;
    const q = findEmojiQuery(ta.value, ta.selectionStart);
    return q !== null && q.start === query.start;
  }

  function choose(index: number) {
    const ta = textareaRef.current;
    const c = candidates[index];
    if (!ta || !query || !c || !isCurrent(ta)) return;
    const from = query.start;
    const to = ta.selectionStart;
    if (document.activeElement !== ta) ta.focus({ preventScroll: true });
    ta.setSelectionRange(from, to);
    let done = false;
    try {
      done = document.execCommand('insertText', false, c.emoji);
    } catch {
      done = false;
    }
    if (!done) {
      // The prototype's setter, not `setRangeText`: React's value tracker (an own property on the element)
      // must not see the new value, or it would treat the `input` event as "nothing changed".
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setValue?.call(ta, ta.value.slice(0, from) + c.emoji + ta.value.slice(to));
      ta.setSelectionRange(from + c.emoji.length, from + c.emoji.length);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const after = from + c.emoji.length;
    ta.setSelectionRange(after, after);
    setCaret(after);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (!open) return false;
    // The caret may have moved without us hearing of it (a key whose keyup never came, a script).
    if (!isCurrent(e.currentTarget)) {
      sync(e.currentTarget);
      return false;
    }
    // An IME conversion owns its keys (same two signals as `isConversationSubmitKeydown`).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return false;
    const n = candidates.length;
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
        e.preventDefault();
        const next = e.key === 'ArrowDown' ? (active + 1) % n : (active - 1 + n) % n;
        setSelection({ name: queryName ?? '', index: next });
        return true;
      }
      case 'Enter':
      case 'Tab':
        // Cmd/Ctrl+Enter still submits; Shift+Tab still goes back.
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
        e.preventDefault();
        choose(active);
        return true;
      case 'Escape':
        // Before the dialog's and the editor's own Esc (the dialogs' document-level listeners check
        // `isEmojiCompletionOpen`; this stops the bubble to the rest).
        e.preventDefault();
        e.stopPropagation();
        setDismissed(query.start);
        return true;
      default:
        return false;
    }
  }

  const popup =
    open ? (
      <EmojiCompletionPopup
        textareaRef={textareaRef}
        anchor={query.start}
        value={value}
        listboxId={listboxId}
        optionId={optionId}
        candidates={candidates}
        active={active}
        onSelect={choose}
      />
    ) : null;

  return {
    onKeyDown,
    textareaProps: {
      onInput: (e) => {
        ensureLoaded();
        if ((e.nativeEvent as { isComposing?: boolean }).isComposing === true) composing.current = true;
        sync(e.currentTarget);
      },
      onSelect: (e) => sync(e.currentTarget),
      onCompositionStart: () => {
        composing.current = true;
        setCaret(null);
      },
      onCompositionEnd: (e) => {
        composing.current = false;
        sync(e.currentTarget);
      },
      onFocus: (e) => {
        ensureLoaded();
        sync(e.currentTarget);
      },
      onBlur: () => setBlurred(true),
      'aria-autocomplete': 'list',
      'aria-controls': open ? listboxId : undefined,
      'aria-activedescendant': open ? optionId(active) : undefined,
      'data-emoji-completion-open': open ? '' : undefined,
    },
    popup,
  };
}

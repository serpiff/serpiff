// @vitest-environment happy-dom
//
// The rewind dialog and the button that opens it (docs/design.md §61): the choices follow what the
// preview says, the warnings follow the choice, and a message without a uuid has no button.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { initialChatState, type ChatState, type RewindDialogState } from '../../lib/claudeChat';
import { ChatTimeline } from './ChatTimeline';
import { RewindDialog } from './RewindDialog';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const dialogState = (over: Partial<RewindDialogState> = {}): RewindDialogState => ({
  messageId: 'u1',
  text: 'change a.txt',
  preview: null,
  busy: false,
  sent: null,
  error: null,
  previewError: null,
  ...over,
});
const preview = (over = {}) => ({ can_rewind: true, changed: ['a.txt', 'b.txt'], insertions: 1, deletions: 2, ...over });

function show(rewind: RewindDialogState, boxFilled = false) {
  const onCancel = vi.fn();
  const onConfirm = vi.fn();
  act(() => root.render(createElement(RewindDialog, { rewind, boxFilled, onCancel, onConfirm })));
  return { onCancel, onConfirm };
}
const radios = () => [...document.querySelectorAll<HTMLInputElement>('input[type=radio]')];
const buttonNamed = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(name));

describe('RewindDialog', () => {
  it('waits for the preview, and cannot be confirmed meanwhile', () => {
    show(dialogState());
    expect(document.body.textContent).toContain('Checking the files…');
    expect(buttonNamed('Rewind')?.hasAttribute('disabled') || buttonNamed('Rewind')?.getAttribute('aria-disabled') === 'true').toBe(true);
  });

  it('lists the files and the warning, and sends the default choice', () => {
    const { onConfirm } = show(dialogState({ preview: preview() }));
    expect(document.body.textContent).toContain('Files to restore (2, +1 −2)');
    expect(document.body.textContent).toContain('a.txt');
    expect(document.body.textContent).toContain('Files changed with Bash commands are not restored.');
    expect(radios().map((r) => r.checked)).toEqual([true, false, false]);
    act(() => buttonNamed('Rewind')!.click());
    expect(onConfirm).toHaveBeenCalledWith('both');
  });

  it('drops the warning for a conversation-only choice', () => {
    show(dialogState({ preview: preview() }));
    act(() => radios()[1].click());
    expect(document.body.textContent).not.toContain('Bash commands');
  });

  it('turns off the code choices when no file changed', () => {
    show(dialogState({ preview: preview({ changed: [] }) }));
    expect(radios().map((r) => r.disabled)).toEqual([true, false, true]);
    expect(radios()[1].checked).toBe(true);
    expect(document.body.textContent).toContain('No files changed since this message.');
    expect(document.body.textContent).not.toContain('Bash commands');
  });

  it('says so when the changes were not recorded', () => {
    show(dialogState({ preview: preview({ can_rewind: false, changed: ['x'], error: 'No file checkpoint' }) }));
    expect(radios().map((r) => r.disabled)).toEqual([true, false, true]);
    expect(document.body.textContent).toContain('File changes from this message were not recorded.');
  });

  it('notes that the message box is replaced, for a conversation choice only', () => {
    show(dialogState({ preview: preview() }), true);
    expect(document.body.textContent).toContain('The text in the message box is replaced.');
    act(() => radios()[2].click());
    expect(document.body.textContent).not.toContain('The text in the message box is replaced.');
  });

  it('shows the busy button and the error', () => {
    show(dialogState({ preview: preview(), busy: true }));
    expect(buttonNamed('Rewinding')?.getAttribute('aria-busy')).toBe('true');
    show(dialogState({ preview: preview(), error: { status: 409, code: 'cannot_rewind_files', message: 'nope, no checkpoint' } }));
    expect(document.querySelector('[role=alert]')?.textContent).toBe("The files can't be restored: nope, no checkpoint");
  });
});

describe('RewindDialog errors', () => {
  it('keeps the conversation choice and says why when the preview failed', () => {
    const failed = { status: 500, code: 'rewind_timeout', message: 'slow' };
    show(
      dialogState({
        preview: { can_rewind: false, error: 'slow', changed: [], insertions: 0, deletions: 0 },
        previewError: failed,
      }),
    );
    expect(radios().map((r) => r.disabled)).toEqual([true, false, true]);
    expect(document.body.textContent).toContain('Claude did not answer in time.');
    expect(buttonNamed('Rewind')?.hasAttribute('disabled')).toBe(false);
  });

  it('says the files may be restored later when the timeout came after Rewind was pressed', () => {
    show(dialogState({ preview: preview(), sent: 'both', error: { status: 500, code: 'rewind_timeout', message: 'slow' } }));
    expect(document.querySelector('[role=alert]')?.textContent).toBe("Claude didn't answer in time. If it restores the files later, you'll be told.");
  });

  it('cannot be confirmed when nothing can be rewound, and says so in its own words', () => {
    show(dialogState({ error: { status: 409, code: 'session_running', message: 'x' } }));
    expect(document.querySelector('[role=alert]')?.textContent).toContain("can't be rewound here");
    expect(buttonNamed('Rewind')?.hasAttribute('disabled')).toBe(true);
  });

  it('names the choices apart from the heading', () => {
    show(dialogState({ preview: preview() }));
    expect(document.querySelector('[role=radiogroup]')?.getAttribute('aria-label')).toBe('What to rewind');
  });

  it('moves the focus to the conversation choice when the code ones go off', () => {
    show(dialogState());
    act(() => radios()[0].focus());
    // A disabled radio lets go of the focus.
    act(() => (document.activeElement as HTMLElement).blur());
    show(dialogState({ preview: preview({ changed: [] }) }));
    expect(document.activeElement).toBe(radios()[1]);
  });

  it('leaves the focus alone when it is elsewhere in the dialog', () => {
    show(dialogState());
    act(() => buttonNamed('Cancel')!.focus());
    show(dialogState({ preview: preview({ changed: [] }) }));
    expect(document.activeElement).toBe(buttonNamed('Cancel'));
  });

  it('cannot be pressed again after claude failed to start', () => {
    show(dialogState({ preview: preview(), error: { status: 500, code: 'rewind_start_failed', message: 'no claude' } }));
    expect(document.querySelector('[role=alert]')?.textContent).toContain("Claude couldn't start.");
    expect(buttonNamed('Rewind')?.hasAttribute('disabled')).toBe(true);
  });
});

describe('the rewind button of a message', () => {
  const state = (over: Partial<ChatState> = {}): ChatState => ({
    ...initialChatState(),
    ready: true,
    running: true,
    items: [
      { kind: 'user', id: 1, text: 'with', uuid: 'u1', attachments: [] },
      { kind: 'user', id: 2, text: 'without', attachments: [] },
    ],
    ...over,
  });
  const render = (s: ChatState, onRewind = vi.fn()) => {
    act(() => root.render(createElement(ChatTimeline, { state: s, onAnswer: vi.fn(), onRewind })));
    return onRewind;
  };
  const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Rewind to here"]')];

  it('appears only on a message with a uuid, and opens the dialog for it', () => {
    const onRewind = render(state());
    expect(buttons()).toHaveLength(1);
    act(() => buttons()[0].click());
    expect(onRewind).toHaveBeenCalledWith('u1');
  });

  it('is off while Claude works, with the reason as its title', () => {
    const onRewind = render(state({ busy: true }));
    expect(buttons()[0].getAttribute('aria-disabled')).toBe('true');
    expect(buttons()[0].title).toContain('while Claude is working');
    act(() => buttons()[0].click());
    expect(onRewind).not.toHaveBeenCalled();
  });
});

describe('the rewind button while a conversation is starting', () => {
  it('is off while a start waits for its answer', () => {
    const state: ChatState = {
      ...initialChatState(),
      ready: true,
      running: true,
      starts: 1,
      items: [{ kind: 'user', id: 1, text: 'with', uuid: 'u1', attachments: [] }],
    };
    act(() => root.render(createElement(ChatTimeline, { state, onAnswer: vi.fn(), onRewind: vi.fn() })));
    const b = container.querySelector<HTMLButtonElement>('button[aria-label="Rewind to here"]');
    expect(b?.getAttribute('aria-disabled')).toBe('true');
    expect(b?.title).toContain('starting');
  });
});

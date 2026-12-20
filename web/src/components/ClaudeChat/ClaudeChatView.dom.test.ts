// @vitest-environment happy-dom
//
// The chat's drop overlay (docs/design.md §63): shown while a file drag keeps coming over it, gone when the drag
// leaves, ends, is dropped, or simply stops coming (a child that vanished mid-drag).

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetDrafts } from '../../lib/chatDrafts';
import { initialChatState } from '../../lib/claudeChat';
import { overrideRemoteModeForStory } from '../../lib/remoteAccess';
import { ClaudeChatView, DRAG_IDLE_MS, DRAG_LEAVE_MS } from './ClaudeChatView';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root.render(
      createElement(ClaudeChatView, {
        state: { ...initialChatState(), ready: true },
        notice: null,
        model: 'opus',
        effort: 'medium',
        mode: 'manual',
        sessions: [],
        onSend: () => true,
        onAnswer: vi.fn(),
        onInterrupt: vi.fn(),
        onEnd: vi.fn(),
        onSelectConversation: vi.fn(),
        onModel: vi.fn(),
        onEffort: vi.fn(),
        onMode: vi.fn(),
        onDismissError: vi.fn(),
        onReconnect: vi.fn(),
      }),
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

const chat = () => container.querySelector('[data-claude-chat]') as HTMLElement;
const overlay = () => container.querySelector('[data-chat-drop-overlay]');

function drag(target: Element, type: string, over: { types?: string[]; relatedTarget?: Element | null; files?: File[] } = {}) {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', { value: { types: over.types ?? ['Files'], files: over.files ?? [], dropEffect: 'none' } });
  Object.defineProperty(ev, 'relatedTarget', { value: over.relatedTarget ?? null });
  act(() => {
    target.dispatchEvent(ev);
  });
  return ev;
}

describe('ClaudeChatView drop target', () => {
  it('shows the overlay for a file drag and not for another kind of drag', () => {
    drag(chat(), 'dragenter', { types: ['text/plain'] });
    expect(overlay()).toBeNull();
    const ev = drag(chat(), 'dragenter');
    expect(ev.defaultPrevented).toBe(true);
    expect(overlay()).not.toBeNull();
  });

  it('moving between children keeps it; leaving to an outside element hides it; to nowhere leaves it to the timer', () => {
    const child = chat().firstElementChild as Element;
    drag(chat(), 'dragenter');
    drag(child, 'dragleave', { relatedTarget: chat() });
    expect(overlay()).not.toBeNull();
    drag(child, 'dragleave', { relatedTarget: null });
    expect(overlay()).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(DRAG_LEAVE_MS + 10);
    });
    expect(overlay()).toBeNull();
    drag(chat(), 'dragover');
    drag(child, 'dragleave', { relatedTarget: document.body });
    expect(overlay()).toBeNull();
  });

  it('survives the slow dragover of WebKit (every 350ms)', () => {
    drag(chat(), 'dragenter');
    for (let i = 0; i < 4; i += 1) {
      act(() => {
        vi.advanceTimersByTime(350);
      });
      expect(overlay()).not.toBeNull();
      drag(chat(), 'dragover');
    }
  });

  it('goes at once on a drop, and on a drop or dragend anywhere', () => {
    drag(chat(), 'dragenter');
    drag(chat(), 'drop');
    expect(overlay()).toBeNull();
    drag(chat(), 'dragenter');
    drag(document.body, 'drop');
    expect(overlay()).toBeNull();
    drag(chat(), 'dragenter');
    drag(document.body, 'dragend');
    expect(overlay()).toBeNull();
  });

  it('stays while dragover keeps coming and goes once it stops (a child removed mid-drag)', () => {
    drag(chat(), 'dragenter');
    for (let i = 0; i < 3; i += 1) {
      act(() => {
        vi.advanceTimersByTime(DRAG_IDLE_MS - 10);
      });
      drag(chat(), 'dragover');
    }
    expect(overlay()).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(DRAG_IDLE_MS + 10);
    });
    expect(overlay()).toBeNull();
  });
});

describe('ClaudeChatView draftKey (docs/design.md §66)', () => {
  it('passes the key to the message box so its text is kept', () => {
    localStorage.clear();
    resetDrafts();
    const view = (key: string) =>
      createElement(ClaudeChatView, {
        state: { ...initialChatState(), ready: true },
        notice: null,
        model: 'opus',
        effort: 'medium',
        mode: 'manual',
        sessions: [],
        draftKey: key,
        onSend: () => true,
        onAnswer: vi.fn(),
        onInterrupt: vi.fn(),
        onEnd: vi.fn(),
        onSelectConversation: vi.fn(),
        onModel: vi.fn(),
        onEffort: vi.fn(),
        onMode: vi.fn(),
        onDismissError: vi.fn(),
        onReconnect: vi.fn(),
      });
    const textarea = () => container.querySelector('textarea') as HTMLTextAreaElement;
    act(() => root.render(view('7:')));
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea(), 'kept');
      textarea().dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => root.render(null));
    act(() => root.render(view('7:')));
    expect(textarea().value).toBe('kept');
    act(() => root.render(null));
    act(() => root.render(view('8:')));
    expect(textarea().value).toBe('');
  });
});

describe('ClaudeChatView working mark', () => {
  it('says "working" only in a hidden live region while a turn runs (no visible text or spinner), and keeps the result line', () => {
    const view = (busy: boolean) =>
      createElement(ClaudeChatView, {
        state: { ...initialChatState(), ready: true, busy },
        notice: null,
        model: 'opus',
        effort: 'medium',
        mode: 'manual',
        sessions: [],
        onSend: () => true,
        onAnswer: vi.fn(),
        onInterrupt: vi.fn(),
        onEnd: vi.fn(),
        onSelectConversation: vi.fn(),
        onModel: vi.fn(),
        onEffort: vi.fn(),
        onMode: vi.fn(),
        onDismissError: vi.fn(),
        onReconnect: vi.fn(),
      });
    act(() => root.render(view(false)));
    expect(container.querySelector('[aria-live="polite"]')!.textContent).toBe('');
    act(() => root.render(view(true)));
    const live = container.querySelector('[aria-live="polite"]')!;
    expect(live.textContent).toBe('Claude is working…');
    expect(live.querySelector('span')!.className).toContain('visuallyHidden');
    expect(container.querySelector('button[aria-label="Stop"]')).not.toBeNull();
  });

  it('shows the model and the mode in the message box, not in the top row', () => {
    const top = container.querySelector('select')!.closest('div')!;
    expect(top.querySelectorAll('select')).toHaveLength(1);
    expect(container.querySelectorAll('select')).toHaveLength(5);
    expect((container.querySelector('select[aria-label="Model"]') as HTMLSelectElement).value).toBe('opus');
  });
});

// Going to the end on a send (docs/design.md §47, Issue #1343). happy-dom has no layout: a scroll position that
// can be set and read back (not clamped), a content of 1000px and a viewport of 200px.
describe('ClaudeChatView scroll to the end on send', () => {
  const tops = new WeakMap<Element, number>();
  const saved = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  const savedClient = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
  beforeEach(() => {
    Object.defineProperty(Element.prototype, 'scrollTop', { configurable: true, get() { return tops.get(this as Element) ?? 0; }, set(v: number) { tops.set(this as Element, v); } });
    Object.defineProperty(Element.prototype, 'scrollHeight', { configurable: true, get: () => 1000 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 200 });
  });
  afterEach(() => {
    act(() => root.render(null));
    if (saved !== undefined) Object.defineProperty(Element.prototype, 'scrollTop', saved);
    delete (Element.prototype as unknown as Record<string, unknown>).scrollHeight;
    if (savedClient !== undefined) Object.defineProperty(HTMLElement.prototype, 'clientHeight', savedClient);
  });

  const user = (id: number) => ({ kind: 'user' as const, id, text: `m${id}`, attachments: [] });
  const draw = (state: Partial<ReturnType<typeof initialChatState>>, onSend: () => boolean, onAnswer = vi.fn()) =>
    act(() =>
      root.render(
        createElement(ClaudeChatView, {
          state: { ...initialChatState(), ready: true, running: true, ...state },
          notice: null,
          model: 'opus',
          effort: 'medium',
          mode: 'manual',
          sessions: [],
          onSend,
          onAnswer,
          onInterrupt: vi.fn(),
          onEnd: vi.fn(),
          onSelectConversation: vi.fn(),
          onModel: vi.fn(),
          onEffort: vi.fn(),
          onMode: vi.fn(),
          onDismissError: vi.fn(),
          onReconnect: vi.fn(),
        }),
      ),
    );
  const log = () => container.querySelector('[data-chat-timeline]') as HTMLElement;
  const toBottom = () => container.querySelector('[data-chat-to-bottom]');
  const scrollTo = (top: number) =>
    act(() => {
      log().scrollTop = top;
      log().dispatchEvent(new Event('scroll', { bubbles: true }));
    });
  const sendText = (text: string) => {
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(ta, text);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => void ta.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' })));
  };

  it('goes to the end and follows again when the send is accepted', () => {
    draw({ items: [user(1)] }, () => true);
    scrollTo(40);
    expect(toBottom()).not.toBeNull();
    sendText('hi');
    expect(log().scrollTop).toBe(1000);
    expect(toBottom()).toBeNull();
  });

  it('does not move when the send is turned away', () => {
    draw({ items: [user(1)] }, () => false);
    scrollTo(40);
    sendText('hi');
    expect(log().scrollTop).toBe(40);
    expect(toBottom()).not.toBeNull();
  });

  it('goes to the end when the message goes into the waiting line, and not when it is sent later', () => {
    draw({ items: [user(1)], busy: true }, () => true);
    scrollTo(40);
    sendText('later');
    draw({ items: [user(1)], busy: true, queued: [{ text: 'later', attachments: [] }] }, () => true);
    expect(log().scrollTop).toBe(1000);
    scrollTo(40); // the reader goes back up
    draw({ items: [user(1), user(2)], queued: [] }, () => true); // the waiting message is sent
    expect(log().scrollTop).toBe(40);
  });

  it('does not move when a permission is answered', () => {
    const onAnswer = vi.fn();
    const permission = { kind: 'permission' as const, id: 2, requestId: 'r1', toolName: 'Bash', description: 'x', input: { command: 'ls' }, alwaysMode: null, status: 'pending' as const };
    draw({ items: [user(1), permission] }, () => true, onAnswer);
    scrollTo(40);
    act(() => void (container.querySelector('[data-permission-request] button:last-of-type') as HTMLButtonElement).click());
    expect(onAnswer).toHaveBeenCalled();
    expect(log().scrollTop).toBe(40);
  });
});

// docs/design.md §98: from outside there is no drop target (the server refuses attachments) and no rewind.
describe('ClaudeChatView from outside', () => {
  let undo: () => void;
  beforeEach(() => {
    undo = overrideRemoteModeForStory(true);
  });
  afterEach(() => undo());

  const render = (extra: Partial<Parameters<typeof ClaudeChatView>[0]> = {}) =>
    act(() =>
      root.render(
        createElement(ClaudeChatView, {
          state: { ...initialChatState(), ready: true, items: [{ kind: 'user', id: 1, text: 'hello', uuid: 'u1', attachments: [] }] },
          notice: null,
          model: 'opus',
          effort: 'medium',
          mode: 'manual',
          sessions: [],
          onSend: () => true,
          onAnswer: vi.fn(),
          onInterrupt: vi.fn(),
          onEnd: vi.fn(),
          onSelectConversation: vi.fn(),
          onModel: vi.fn(),
          onEffort: vi.fn(),
          onMode: vi.fn(),
          onDismissError: vi.fn(),
          onReconnect: vi.fn(),
          onRewindOpen: vi.fn(),
          onRewindCancel: vi.fn(),
          onRewind: vi.fn(),
          ...extra,
        }),
      ),
    );

  it('shows no drop overlay for a file drag, and takes the drag all the same', () => {
    render();
    const ev = drag(chat(), 'dragenter');
    expect(ev.defaultPrevented).toBe(true);
    expect(overlay()).toBeNull();
  });

  it('has no rewind button on a message, where the Mac\'s own page has one', () => {
    undo();
    render();
    expect(container.querySelector('[data-chat-bubble="user"] button[aria-label*="ewind"]')).not.toBeNull();
    undo = overrideRemoteModeForStory(true);
    render();
    expect(container.querySelector('[data-chat-bubble="user"]')).not.toBeNull();
    expect(container.querySelector('[data-chat-bubble="user"] button[aria-label*="ewind"]')).toBeNull();
  });
});

// docs/design.md §104: a standalone chat has one conversation, so the picker and the button that ends it (`stop`) are not drawn.
describe('ClaudeChatView controls', () => {
  const props = {
    state: { ...initialChatState(), ready: true },
    notice: null,
    model: 'opus' as const,
    effort: 'medium' as const,
    mode: 'manual' as const,
    sessions: [],
    onSend: () => true,
    onAnswer: vi.fn(),
    onInterrupt: vi.fn(),
    onEnd: vi.fn(),
    onSelectConversation: vi.fn(),
    onModel: vi.fn(),
    onEffort: vi.fn(),
    onMode: vi.fn(),
    onDismissError: vi.fn(),
    onReconnect: vi.fn(),
  };

  it('draws the conversation picker and End by default, and neither with hideControls', () => {
    expect(container.querySelector('[data-chat-controls]')).not.toBeNull();
    act(() => root.render(createElement(ClaudeChatView, { ...props, hideControls: true })));
    expect(container.querySelector('[data-chat-controls]')).toBeNull();
    expect(chat()).not.toBeNull();
  });
});

// docs/design.md §110: the box's Up key goes back through what this conversation was sent (items, in flight, queued), as the view hands it over.
describe('ClaudeChatView input history', () => {
  it('hands the conversation\'s messages to the box', () => {
    const state = {
      ...initialChatState(),
      ready: true,
      items: [{ kind: 'user' as const, id: 1, text: 'first', attachments: [] }, { kind: 'user' as const, id: 2, text: 'second', attachments: [] }],
      inFlight: [{ text: 'sending', attachments: [] }],
      queued: [{ text: 'queued', attachments: [] }],
    };
    act(() =>
      root.render(
        createElement(ClaudeChatView, {
          state, notice: null, model: 'opus', effort: 'medium', mode: 'manual', sessions: [], onSend: () => true, onAnswer: vi.fn(), onInterrupt: vi.fn(), onEnd: vi.fn(), onSelectConversation: vi.fn(),
          onModel: vi.fn(), onEffort: vi.fn(), onMode: vi.fn(), onDismissError: vi.fn(), onReconnect: vi.fn(),
        }),
      ),
    );
    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    const up = () => act(() => void ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })));
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      up();
      seen.push(ta.value);
    }
    expect(seen).toEqual(['queued', 'sending', 'second', 'first']);
  });
});

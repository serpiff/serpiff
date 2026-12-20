// @vitest-environment happy-dom
//
// Answering AskUserQuestion in the chat (docs/design.md §87), through the real hook and view: the
// question takes the message box's place (the box stays, with its text), is answered one question at
// a time, sends `permission` with `answers`, waits for the server's answer, and leaves a line.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetDrafts } from '../../lib/chatDrafts';
import { clearRegisteredWork, hasRegisteredWork } from '../../lib/unsentWork';
import { forgetChatPrefs } from '../../lib/claudeChatPrefs';
import { ClaudeChatView } from './ClaudeChatView';
import { useClaudeChat } from './useClaudeChat';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSocket {
  static instances: FakeSocket[] = [];
  static readonly OPEN = 1;
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  say(event: Record<string, unknown>) {
    act(() => this.onmessage?.({ data: JSON.stringify(event) }));
  }
}

function Harness() {
  const chat = useClaudeChat(1, 'tok');
  return createElement(ClaudeChatView, {
    state: chat.state,
    notice: null,
    model: chat.model,
    effort: chat.effort,
    mode: chat.mode,
    sessions: [],
    onSend: chat.send,
    onAnswer: chat.answer,
    onAnswerQuestion: chat.answerQuestion,
    onInterrupt: chat.interrupt,
    onEnd: chat.stop,
    onSelectConversation: chat.selectConversation,
    onModel: chat.changeModel,
    onEffort: chat.changeEffort,
    onMode: chat.changeMode,
    onDismissError: chat.dismissError,
    onReconnect: chat.reconnect,
    onRewindOpen: chat.openRewind,
    onRewindCancel: chat.closeRewind,
    onRewind: chat.rewind,
    onOpenAgent: chat.openAgent,
    onViewAgents: chat.viewAgents,
    onAgentInlineShown: chat.agentInlineShown,
  });
}

let container: HTMLDivElement;
let root: Root;
let sock: FakeSocket;
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(5); });

const click = (el: Element | null) => act(() => (el as HTMLElement).click());
const panel = () => container.querySelector<HTMLElement>('[data-question-request]');
const button = (name: string) => [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === name) ?? null;
const choice = (label: string) => [...container.querySelectorAll<HTMLInputElement>('[data-question-request] input')].find((i) => i.closest('label')?.textContent?.startsWith(label)) as HTMLInputElement;
const permissions = () => sock.sent.filter((m) => m.type === 'permission');
const box = () => container.querySelector('textarea') as HTMLTextAreaElement;
/** Hidden by the question: the element or one of its ancestors carries `data-ask-hide`. */
const hidden = (el: Element | null) => el !== null && el.closest('[data-ask-hide]') !== null;
function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  act(() => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const fruit = { question: 'Which fruit?', header: 'Fruit', multiSelect: false, options: [{ label: 'Apple', description: 'red' }, { label: 'Banana', description: 'yellow' }, { label: 'Cherry', description: 'small' }] };
const colors = { question: 'Which colors?', header: 'Color', multiSelect: true, options: [{ label: 'Red', description: '' }, { label: 'Green', description: '' }, { label: 'Blue', description: '' }] };
const ask = (id: string, questions: unknown[] = [fruit, colors]) => ({ type: 'permission_request', request_id: id, tool_name: 'AskUserQuestion', tool_use_id: `t-${id}`, description: '', input: { questions }, always_mode: null });

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  forgetChatPrefs();
  resetDrafts();
  clearRegisteredWork();
  FakeSocket.instances = [];
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeSocket;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(createElement(Harness)));
  await tick();
  sock = FakeSocket.instances[FakeSocket.instances.length - 1];
  act(() => sock.open());
  sock.say({ type: 'replayed', running: true, busy: true, session_id: 's1', model: null, permission_mode: null });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('unsent work (§107)', () => {
  it('a picked answer holds it until the answer is gone; an untouched panel does not', () => {
    sock.say(ask('r1'));
    expect(hasRegisteredWork()).toBe(false);
    click(choice('Banana'));
    expect(hasRegisteredWork()).toBe(true);
    sock.say({ type: 'permission_answered', request_id: 'r1', answer: 'denied' });
    expect(hasRegisteredWork()).toBe(false);
  });

  it('a message queued behind a permission request holds it until it is sent', () => {
    sock.say({ type: 'permission_request', request_id: 'p1', tool_name: 'Bash', tool_use_id: 't-p1', description: '', input: { command: 'ls' }, always_mode: null });
    typeInto(box(), 'later please');
    act(() => {
      box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(hasRegisteredWork()).toBe(true);
    sock.say({ type: 'permission_answered', request_id: 'p1', answer: 'denied' });
    expect(hasRegisteredWork()).toBe(false);
  });
});

describe('the question panel', () => {
  it('shows nothing in the timeline while waiting, and the permission card for an unreadable one', () => {
    sock.say(ask('r1'));
    expect(panel()).not.toBeNull();
    expect(container.querySelector('[data-permission-request]')).toBeNull();
    sock.say({ ...ask('r2'), input: { questions: 'nope' } });
    expect(container.querySelector('[data-permission-request="r2"]')).not.toBeNull();
  });

  it('takes the box place, keeps what was typed, keeps Stop and the selectors, and drops send, attach and the send key', () => {
    typeInto(box(), 'half a thought');
    sock.say(ask('r1'));
    expect(container.querySelector('[data-asking]')).not.toBeNull();
    expect(hidden(box())).toBe(true);
    expect(hidden(container.querySelector('button[aria-label="Attach files"]'))).toBe(true);
    // The send key's select and its wrap with the drawn label are hidden together.
    const sendKey = container.querySelector('select[aria-label="Send key"]');
    expect(sendKey).not.toBeNull();
    expect(hidden(sendKey)).toBe(true);
    expect(hidden(sendKey?.parentElement ?? null)).toBe(true);
    expect(container.querySelector('button[aria-label="Interrupt"], button[aria-label="Stop"]')).not.toBeNull();
    expect(hidden(container.querySelector('select[aria-label="Model"]'))).toBe(false);
    // The places the focus goes back to find the panel, not the hidden box.
    expect(container.querySelectorAll('[data-chat-input]')).toHaveLength(1);
    expect(container.querySelector('[data-chat-input]')).toBe(panel());
    sock.say({ type: 'permission_answered', request_id: 'r1', answer: 'denied' });
    expect(panel()).toBeNull();
    expect(container.querySelector('[data-asking]')).toBeNull();
    expect(box().value).toBe('half a thought');
    expect(container.querySelector('[data-chat-input]')).toBe(box());
  });

  it('takes no file drag while a question is there, and shows no overlay', () => {
    sock.say(ask('r1'));
    const ev = new Event('dragenter', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], files: [], dropEffect: 'none' } });
    act(() => {
      container.querySelector('[data-claude-chat]')!.dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-chat-drop-overlay]')).toBeNull();
  });

  it('goes one question at a time and answers only when all are answered', () => {
    sock.say(ask('r1'));
    expect(container.textContent).toContain('1 / 2');
    expect(container.textContent).toContain('Which fruit?');
    expect(container.textContent).toContain('yellow');
    expect(button('Answer')).toBeNull();
    click(choice('Banana'));
    click(button('Next'));
    expect(container.textContent).toContain('2 / 2');
    expect(container.textContent).toContain('Which colors?');
    expect(button('Answer')?.disabled).toBe(true);
    click(choice('Blue'));
    click(choice('Red'));
    // The step list marks both answered, and a press goes back to one.
    expect(container.querySelectorAll('[data-question-request] [data-answered="true"]')).toHaveLength(2);
    click(button('Back'));
    expect(container.textContent).toContain('Which fruit?');
    expect(choice('Banana').checked).toBe(true);
    click(container.querySelectorAll<HTMLElement>('[data-question-request] ol button')[1]);
    expect(button('Answer')?.disabled).toBe(false);
    click(button('Answer'));
    expect(permissions()).toEqual([{ type: 'permission', request_id: 'r1', allow: true, answers: { 'Which fruit?': 'Banana', 'Which colors?': 'Red, Blue' } }]);
  });

  describe('Enter in the Other field', () => {
    const other = () => container.querySelector<HTMLInputElement>('[data-question-request] input[aria-label="Your own answer"]')!;
    const press = (init: KeyboardEventInit & { keyCode?: number } = {}) => {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
      if (init.keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: init.keyCode });
      act(() => {
        other().dispatchEvent(ev);
      });
      return ev;
    };
    const typeOther = (text: string) => {
      click(choice('Other'));
      typeInto(other(), text);
    };

    it('answers a single question', () => {
      sock.say(ask('r1', [fruit]));
      typeOther('Durian');
      const ev = press();
      expect(ev.defaultPrevented).toBe(true);
      expect(permissions()).toEqual([{ type: 'permission', request_id: 'r1', allow: true, answers: { 'Which fruit?': 'Durian' } }]);
    });

    it('goes to the next question and focuses its first option, radio or checkbox', () => {
      sock.say(ask('r1', [colors, fruit]));
      click(choice('Green'));
      click(choice('Other'));
      typeInto(other(), 'Pink');
      press();
      expect(container.textContent).toContain('2 / 2');
      expect(document.activeElement).toBe(choice('Apple'));
      expect(permissions()).toHaveLength(0);
    });

    it('focuses the first checkbox of a multiple-choice next question', () => {
      sock.say(ask('r1', [fruit, colors]));
      typeOther('Durian');
      press();
      expect(container.textContent).toContain('2 / 2');
      expect(document.activeElement).toBe(choice('Red'));
    });

    it('does nothing while the current question is not answered', () => {
      sock.say(ask('r1', [fruit, colors]));
      typeOther('   ');
      other().focus();
      press();
      expect(container.textContent).toContain('1 / 2');
      expect(permissions()).toHaveLength(0);
      expect(document.activeElement).toBe(other());
    });

    it('does not send on the last question while an earlier one is unanswered', () => {
      sock.say(ask('r1', [fruit, colors]));
      click(button('Next'));
      typeOther('Pink');
      press();
      expect(permissions()).toHaveLength(0);
      expect(container.textContent).toContain('2 / 2');
    });

    it('does nothing for a composition, a repeat, Shift or Alt', () => {
      sock.say(ask('r1', [fruit]));
      typeOther('Durian');
      press({ isComposing: true });
      press({ keyCode: 229 });
      press({ repeat: true });
      press({ shiftKey: true });
      press({ altKey: true });
      expect(permissions()).toHaveLength(0);
    });

    it('works with Cmd and Ctrl too', () => {
      sock.say(ask('r1', [fruit]));
      typeOther('Durian');
      press({ metaKey: true });
      expect(permissions()).toHaveLength(1);
    });

    it('works with Ctrl too', () => {
      sock.say(ask('r1', [fruit]));
      typeOther('Durian');
      press({ ctrlKey: true });
      expect(permissions()).toHaveLength(1);
    });

    it('does not move the focus to the options when Back is pressed after Enter went next', () => {
      sock.say(ask('r1', [fruit, colors]));
      typeOther('Durian');
      press();
      expect(document.activeElement).toBe(choice('Red'));
      const back = button('Back')!;
      back.focus();
      click(back);
      expect(container.textContent).toContain('1 / 2');
      // Not `toBe(back)`: a browser takes the focus off Back once it is disabled on the first question.
      expect(document.activeElement).not.toBe(choice('Apple'));
    });

    it('shows the too-long alert and sends nothing when the answer is over the size the server takes', () => {
      sock.say(ask('r1', [fruit]));
      typeOther('あ'.repeat(2000));
      press();
      expect(permissions()).toHaveLength(0);
      expect(container.querySelector('[data-question-request] [role="alert"]')?.textContent).toContain('too long');
    });
  });

  it('does not take Other with a blank text as an answer, and sends the text trimmed', () => {
    sock.say(ask('r1', [fruit]));
    click(choice('Other'));
    typeInto(container.querySelector<HTMLInputElement>('[data-question-request] input[aria-label="Your own answer"]')!, '   ');
    expect(button('Answer')?.disabled).toBe(true);
    typeInto(container.querySelector<HTMLInputElement>('[data-question-request] input[aria-label="Your own answer"]')!, ' Durian ');
    expect(button('Answer')?.disabled).toBe(false);
    click(button('Answer'));
    expect(permissions()[0]).toMatchObject({ allow: true, answers: { 'Which fruit?': 'Durian' } });
  });

  it('stops the buttons until the answer comes, and the line is made from it', () => {
    sock.say(ask('r1', [fruit]));
    click(choice('Cherry'));
    click(button('Answer'));
    expect(button('Answer')?.disabled).toBe(true);
    expect(button("Don't answer")?.disabled).toBe(true);
    expect(choice('Apple').disabled).toBe(true);
    expect(panel()).not.toBeNull();
    sock.say({ type: 'permission_answered', request_id: 'r1', answer: 'allowed', answers: { 'Which fruit?': 'Cherry' } });
    expect(panel()).toBeNull();
    expect(container.querySelector('[data-question-status="allowed"]')?.textContent).toBe('Answered the questions: Fruit → Cherry');
  });

  it('is released by a refusal of the answers, which shows in the panel and not in the strip', () => {
    sock.say(ask('r1', [fruit]));
    click(choice('Cherry'));
    click(button('Answer'));
    sock.say({ type: 'error', status: 400, code: 'invalid_request', message: 'answers too long' });
    expect(panel()?.textContent).toContain('answers too long');
    expect(button('Answer')?.disabled).toBe(false);
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(container.querySelector('[role="alert"]')?.closest('[data-question-request]')).not.toBeNull();
    // Sent again, the refusal goes until the next one.
    click(button('Answer'));
    expect(panel()?.textContent).not.toContain('answers too long');
  });

  it('is not released by another error, which shows in the strip as always', () => {
    sock.say(ask('r1', [fruit]));
    click(choice('Cherry'));
    click(button('Answer'));
    sock.say({ type: 'error', status: 409, code: 'control_failed', message: 'no such model' });
    expect(button('Answer')?.disabled).toBe(true);
    const strip = [...container.querySelectorAll('[role="alert"]')].find((e) => !e.closest('[data-question-request]'));
    expect(strip?.textContent).toContain('no such model');
  });

  it('shows the second question with nothing chosen after the first was answered', () => {
    sock.say(ask('r1', [fruit]));
    sock.say(ask('r2', [fruit]));
    click(choice('Banana'));
    click(button('Answer'));
    sock.say({ type: 'permission_answered', request_id: 'r1', answer: 'allowed', answers: { 'Which fruit?': 'Banana' } });
    expect(panel()?.getAttribute('data-question-request')).toBe('r2');
    expect(choice('Banana').checked).toBe(false);
    expect(button('Answer')?.disabled).toBe(true);
  });

  it('goes back to the box when the question is answered, from the page or from the panel', () => {
    sock.say(ask('r1', [fruit]));
    click(choice('Cherry'));
    sock.say({ type: 'permission_answered', request_id: 'r1', answer: 'allowed', answers: { 'Which fruit?': 'Cherry' } });
    expect(document.activeElement).toBe(box());
    // Not taken from another field.
    sock.say(ask('r2', [fruit]));
    const other = document.createElement('input');
    document.body.appendChild(other);
    other.focus();
    sock.say({ type: 'permission_answered', request_id: 'r2', answer: 'denied' });
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it('does not send answers over the size the server takes (bytes, not characters), and says so', () => {
    sock.say(ask('r1', [fruit]));
    click(choice('Other'));
    // 1500 characters of 3 bytes: 4500 bytes.
    typeInto(container.querySelector<HTMLInputElement>('[data-question-request] input[aria-label="Your own answer"]')!, 'あ'.repeat(1500));
    click(button('Answer'));
    expect(permissions()).toEqual([]);
    expect(panel()?.textContent).toContain('too long');
    // Changing the answer clears the line, and a short one goes.
    typeInto(container.querySelector<HTMLInputElement>('[data-question-request] input[aria-label="Your own answer"]')!, 'あ'.repeat(1000));
    expect(panel()?.textContent).not.toContain('too long');
    click(button('Answer'));
    expect(permissions()).toHaveLength(1);
  });

  it('sends a question called __proto__ as an ordinary key', () => {
    sock.say(ask('r1', [{ ...fruit, question: '__proto__' }]));
    click(choice('Apple'));
    click(button('Answer'));
    expect(JSON.stringify(permissions()[0])).toBe('{"type":"permission","request_id":"r1","allow":true,"answers":{"__proto__":"Apple"}}');
    sock.say({ type: 'permission_answered', request_id: 'r1', answer: 'allowed', answers: JSON.parse('{"__proto__":"Apple"}') });
    expect(container.querySelector('[data-question-status]')?.textContent).toBe('Answered the questions: Fruit → Apple');
  });

  it('takes the refusal off when the answer is changed, and shows a new one', () => {
    sock.say(ask('r1', [fruit]));
    click(choice('Cherry'));
    click(button('Answer'));
    sock.say({ type: 'error', status: 400, code: 'invalid_request', message: 'refused once' });
    expect(panel()?.textContent).toContain('refused once');
    click(choice('Apple'));
    expect(panel()?.textContent).not.toContain('refused once');
    click(button('Answer'));
    sock.say({ type: 'error', status: 400, code: 'invalid_request', message: 'refused once' });
    expect(panel()?.textContent).toContain('refused once');
  });

  it('takes the focus when it was in the box or nowhere, and not from another field', () => {
    const other = document.createElement('input');
    document.body.appendChild(other);
    other.focus();
    sock.say(ask('r1'));
    expect(document.activeElement).toBe(other);
    sock.say({ type: 'permission_answered', request_id: 'r1', answer: 'denied' });
    box().focus();
    sock.say(ask('r2'));
    expect(document.activeElement).toBe(panel());
    other.remove();
  });

  it("declining sends a deny and leaves the 'didn't answer' line", () => {
    sock.say(ask('r1'));
    click(button("Don't answer"));
    expect(permissions()).toEqual([{ type: 'permission', request_id: 'r1', allow: false }]);
    expect(panel()).not.toBeNull();
    sock.say({ type: 'permission_answered', request_id: 'r1', answer: 'denied' });
    expect(container.querySelector('[data-question-status="denied"]')?.textContent).toBe("Didn't answer the questions");
  });

  it('shows the next question when two wait, and a cancelled one leaves the cancelled line', () => {
    sock.say(ask('r1', [fruit]));
    sock.say(ask('r2', [colors]));
    expect(container.textContent).toContain('Which fruit?');
    sock.say({ type: 'permission_cancelled', request_id: 'r1' });
    expect(container.textContent).toContain('Which colors?');
    expect(container.querySelector('[data-question-status="cancelled"]')?.textContent).toBe('No answer needed for the questions');
  });

  it('draws the answered line when the page is opened again, and a plain one for an answer without answers', async () => {
    sock.say(ask('r1'));
    sock.say({ type: 'permission_answered', request_id: 'r1', answer: 'allowed', answers: { 'Which fruit?': 'Apple', 'Which colors?': 'Red, Green' } });
    expect(container.querySelector('[data-question-status]')?.textContent).toBe('Answered the questions: Fruit → Apple / Color → Red, Green');
    // The connection goes and comes back: the server replays what it kept.
    act(() => sock.onclose?.({ code: 1006, reason: '' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    const again = FakeSocket.instances[FakeSocket.instances.length - 1];
    expect(again).not.toBe(sock);
    act(() => again.open());
    sock = again;
    expect(container.querySelector('[data-question-status]')).toBeNull();
    sock.say(ask('r1'));
    sock.say({ type: 'permission_answered', request_id: 'r1', answer: 'allowed', answers: { 'Which fruit?': 'Apple', 'Which colors?': 'Red, Green' } });
    sock.say(ask('r2', [fruit]));
    sock.say({ type: 'permission_answered', request_id: 'r2', answer: 'allowed' });
    sock.say({ type: 'replayed', running: true, busy: false, session_id: 's1', model: null, permission_mode: null });
    const lines = [...container.querySelectorAll('[data-question-status]')].map((e) => e.textContent);
    expect(lines).toEqual(['Answered the questions: Fruit → Apple / Color → Red, Green', 'Answered the questions']);
    expect(panel()).toBeNull();
  });

  it('is hidden with the box while a sub-agent is viewed, and is back after', () => {
    sock.say({ type: 'user', text: 'go', uuid: 'pu1' });
    sock.say({ type: 'assistant', message_id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Agent', input: { description: 'd', prompt: 'p' } }] });
    sock.say({ type: 'task', agent_id: 'a1', status: 'running', tool_use_id: 'tu1' });
    sock.say(ask('r1'));
    click(container.querySelector('[data-agent-open="tu1"]'));
    expect(container.querySelector<HTMLElement>('[data-chat-composer-slot]')?.style.display).toBe('none');
    expect(container.textContent).toContain('A permission request is waiting');
    click(container.querySelector('[data-agent-parent]'));
    expect(container.querySelector<HTMLElement>('[data-chat-composer-slot]')?.style.display).toBe('contents');
    expect(panel()).not.toBeNull();
  });
});

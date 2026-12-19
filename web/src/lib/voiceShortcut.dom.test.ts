// @vitest-environment happy-dom
//
// The key of chat voice input and which box hears it (docs/design.md §82 「入力欄での操作」).

import { afterEach, describe, expect, it } from 'vitest';

import { isMac } from './platform';
import { COMPOSER_SELECTOR, isReachable, isVoiceShortcut, receivesVoiceShortcut, VOICE_ACTIVE_ATTR } from './voiceShortcut';

const key = (over: Partial<Parameters<typeof isVoiceShortcut>[0]> = {}) => ({
  code: 'Space',
  shiftKey: true,
  altKey: false,
  metaKey: isMac,
  ctrlKey: !isMac,
  repeat: false,
  isComposing: false,
  ...over,
});

describe('isVoiceShortcut', () => {
  it('is the command key (control off macOS) with Shift and Space, once per press', () => {
    expect(isVoiceShortcut(key())).toBe(true);
    expect(isVoiceShortcut(key({ shiftKey: false }))).toBe(false);
    expect(isVoiceShortcut(key({ altKey: true }))).toBe(false);
    expect(isVoiceShortcut(key({ metaKey: false, ctrlKey: false }))).toBe(false);
    expect(isVoiceShortcut(key({ metaKey: true, ctrlKey: true }))).toBe(false);
    expect(isVoiceShortcut(key({ code: 'KeyA' }))).toBe(false);
    expect(isVoiceShortcut(key({ repeat: true }))).toBe(false);
    expect(isVoiceShortcut(key({ isComposing: true }))).toBe(false);
  });
});

describe('receivesVoiceShortcut', () => {
  const made: HTMLElement[] = [];
  function box(visible: boolean): HTMLElement {
    const el = document.createElement('div');
    el.setAttribute(COMPOSER_SELECTOR.slice(1, -1), '');
    el.innerHTML = '<textarea></textarea>';
    el.getClientRects = () => (visible ? [{}] : []) as unknown as DOMRectList;
    document.body.appendChild(el);
    made.push(el);
    return el;
  }
  afterEach(() => {
    for (const el of made.splice(0)) el.remove();
    (document.activeElement as HTMLElement | null)?.blur();
  });

  it('is the box with the focus, even when another one comes first', () => {
    const a = box(true);
    const b = box(true);
    b.querySelector('textarea')!.focus();
    expect(receivesVoiceShortcut(b)).toBe(true);
    expect(receivesVoiceShortcut(a)).toBe(false);
  });

  it('is the first box on screen when the focus is in none', () => {
    const hidden = box(false);
    const a = box(true);
    const b = box(true);
    expect(receivesVoiceShortcut(hidden)).toBe(false);
    expect(receivesVoiceShortcut(a)).toBe(true);
    expect(receivesVoiceShortcut(b)).toBe(false);
  });

  it('is nobody while a dialog is open, and a missing box', () => {
    const a = box(true);
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    made.push(dialog);
    expect(receivesVoiceShortcut(a)).toBe(false);
    expect(receivesVoiceShortcut(null)).toBe(false);
  });

  it('passes over a box that is hidden or covered', () => {
    const hidden = box(true);
    hidden.style.visibility = 'hidden';
    const covered = box(true);
    const wrapper = document.createElement('div');
    wrapper.setAttribute('data-covered', '');
    document.body.appendChild(wrapper);
    made.push(wrapper);
    wrapper.appendChild(covered);
    const aria = box(true);
    const ariaWrap = document.createElement('div');
    ariaWrap.setAttribute('aria-hidden', 'true');
    document.body.appendChild(ariaWrap);
    made.push(ariaWrap);
    ariaWrap.appendChild(aria);
    const shown = box(true);
    expect(isReachable(hidden)).toBe(false);
    expect(isReachable(covered)).toBe(false);
    expect(isReachable(aria)).toBe(false);
    expect(isReachable(shown)).toBe(true);
    for (const b of [hidden, covered, aria]) expect(receivesVoiceShortcut(b)).toBe(false);
    expect(receivesVoiceShortcut(shown)).toBe(true);
  });

  it('is the box that is recording or turning speech into text, whatever has the focus or is first', () => {
    const a = box(true);
    const b = box(true);
    a.querySelector('textarea')!.focus();
    b.setAttribute(VOICE_ACTIVE_ATTR, '');
    expect(receivesVoiceShortcut(b)).toBe(true);
    expect(receivesVoiceShortcut(a)).toBe(false);
  });
});

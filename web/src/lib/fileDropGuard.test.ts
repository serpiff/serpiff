// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from 'vitest';

import { installFileDropGuard } from './fileDropGuard';

let uninstall: (() => void) | null = null;
afterEach(() => uninstall?.());

function drag(type: 'dragover' | 'drop', types: string[], dt: { dropEffect: string } = { dropEffect: 'copy' }, onWindowFirst?: (e: Event) => void): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', { value: { types, dropEffect: dt.dropEffect } });
  if (onWindowFirst) document.body.addEventListener(type, onWindowFirst, { once: true });
  document.body.dispatchEvent(ev);
  dt.dropEffect = (ev as unknown as { dataTransfer: { dropEffect: string } }).dataTransfer.dropEffect;
  return ev;
}

describe('installFileDropGuard', () => {
  it('stops a drag with files, so the page does not go to the file', () => {
    uninstall = installFileDropGuard();
    expect(drag('dragover', ['Files']).defaultPrevented).toBe(true);
    expect(drag('drop', ['Files']).defaultPrevented).toBe(true);
  });
  it('leaves other drags of the app alone', () => {
    uninstall = installFileDropGuard();
    expect(drag('dragover', ['text/plain']).defaultPrevented).toBe(false);
    expect(drag('drop', []).defaultPrevented).toBe(false);
  });
  it('shows no drop cursor for a drag nobody took, and leaves the chat\'s copy alone', () => {
    uninstall = installFileDropGuard();
    const outside = { dropEffect: 'copy' };
    drag('dragover', ['Files'], outside);
    expect(outside.dropEffect).toBe('none');
    const chat = { dropEffect: 'move' };
    drag('dragover', ['Files'], chat, (e) => {
      e.preventDefault();
      (e as unknown as { dataTransfer: { dropEffect: string } }).dataTransfer.dropEffect = 'copy';
    });
    expect(chat.dropEffect).toBe('copy');
  });
  it('can be taken off', () => {
    installFileDropGuard()();
    expect(drag('drop', ['Files']).defaultPrevented).toBe(false);
  });
});

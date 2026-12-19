// @vitest-environment happy-dom
//
// `RelocateCloneDialog` on the shared Dialog (docs/design.md §48): Escape / the backdrop close it only while it is
// front-most and not in flight, IME and a press that started inside do not close it, Tab stays inside, and the
// keys do not reach the session panel it is drawn in.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REPO } from '../../../.storybook/fixtures';
import { Dialog } from '../Dialog/Dialog';
import { RelocateCloneDialog } from './RelocateCloneDialog';

const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
}));
vi.mock('../../lib/tauri', () => ({ canPickDirectory: () => false, pickDirectory: async () => null }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const parentKey = vi.fn();

async function mount() {
  await act(async () => {
    root.render(
      createElement(
        'div',
        { onKeyDown: parentKey },
        createElement(
          QueryClientProvider,
          { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
          createElement(RelocateCloneDialog, { repo: REPO, onClose }),
        ),
      ),
    );
  });
}
const frame = () => container.querySelector<HTMLElement>('[role="dialog"]')!;
const press = async (init: KeyboardEventInit) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  await act(async () => void document.dispatchEvent(e));
  return e;
};

beforeEach(() => {
  apiPost.mockReset();
  onClose.mockReset();
  parentKey.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('RelocateCloneDialog', () => {
  it('focuses the path field and closes on Escape', async () => {
    await mount();
    expect(document.activeElement).toBe(container.querySelector('#rcd-path'));
    await press({ key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores Escape during IME composition and leaves it to a dialog above', async () => {
    await mount();
    await press({ key: 'Escape', isComposing: true });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const above = createRoot(host);
    await act(async () => above.render(createElement(Dialog, { title: 'above', onClose: () => {} })));
    await press({ key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => above.unmount());
    host.remove();
  });

  it('does not close on a backdrop release after a press that started inside, but does on a real backdrop click', async () => {
    await mount();
    const backdrop = frame().parentElement!;
    await act(async () => {
      frame().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not close while the relocation is in flight, and swallows the Escape', async () => {
    apiPost.mockReturnValue(new Promise(() => {}));
    await mount();
    const input = container.querySelector<HTMLInputElement>('#rcd-path')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '/new/path');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => void container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    const e = await press({ key: 'Escape' });
    expect(e.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.disabled).toBe(true);
  });

  it('keeps Tab inside and keeps the keys from the panel it is drawn in', async () => {
    await mount();
    (document.activeElement as HTMLElement).blur();
    const e = await press({ key: 'Tab' });
    expect(e.defaultPrevented).toBe(true);
    expect(frame().contains(document.activeElement)).toBe(true);
    await act(async () => void container.querySelector('#rcd-path')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    expect(parentKey).not.toHaveBeenCalled();
  });
});

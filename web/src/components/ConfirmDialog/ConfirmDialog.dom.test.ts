// @vitest-environment happy-dom
//
// The page's confirmation dialog and the queue behind `confirmAction` (docs/design.md §48 「アプリ内の確認と知らせ」).

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { confirmAction } from '../../lib/tauri';
import { Dialog } from '../Dialog/Dialog';
import { ConfirmDialog } from './ConfirmDialog';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const dialog = () => container.querySelector('[role="alertdialog"]');
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;
const click = (label: string) => act(async () => button(label).click());

/** Asks and keeps the answer where the test can read it once it has settled. */
function ask(message: string): { answer: () => boolean | undefined } {
  let value: boolean | undefined;
  void confirmAction(message).then((v) => (value = v));
  return { answer: () => value };
}

beforeEach(async () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(ConfirmDialog)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('ConfirmDialog', () => {
  it('draws nothing until a question is asked', () => {
    expect(dialog()).toBeNull();
  });

  it('shows the message as the dialog label, with no heading, and focuses OK first', async () => {
    ask('Delete it?\nReally.');
    await settle();
    const d = dialog()!;
    expect(d.querySelector('h2')).toBeNull();
    const body = document.getElementById(d.getAttribute('aria-labelledby')!)!;
    expect(body.textContent).toBe('Delete it?\nReally.');
    expect(document.activeElement).toBe(button('OK'));
    expect(container.querySelector('[data-modal-layer]')!.className).toMatch(/gate/);
  });

  it('answers true on OK', async () => {
    const q = ask('Sure?');
    await settle();
    await click('OK');
    expect(q.answer()).toBe(true);
    expect(dialog()).toBeNull();
  });

  it('answers false on Cancel', async () => {
    const q = ask('Sure?');
    await settle();
    await click('Cancel');
    expect(q.answer()).toBe(false);
    expect(dialog()).toBeNull();
  });

  it('answers false on Escape', async () => {
    const q = ask('Sure?');
    await settle();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(q.answer()).toBe(false);
    expect(dialog()).toBeNull();
  });

  it('answers false on a click on the backdrop', async () => {
    const q = ask('Sure?');
    await settle();
    const backdrop = dialog()!.parentElement as HTMLElement;
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.click();
    });
    expect(q.answer()).toBe(false);
  });

  it('Enter on the focused OK answers true', async () => {
    const q = ask('Sure?');
    await settle();
    const ok = button('OK');
    expect(document.activeElement).toBe(ok);
    // A focused button turns Enter into a click (what a browser does).
    await act(async () => {
      ok.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      ok.click();
    });
    expect(q.answer()).toBe(true);
  });

  it('shows questions asked meanwhile one by one, in order, OK focused each time', async () => {
    const a = ask('First?');
    const b = ask('Second?');
    await settle();
    expect(dialog()!.textContent).toContain('First?');
    expect(b.answer()).toBeUndefined();
    await click('Cancel');
    expect(a.answer()).toBe(false);
    expect(dialog()!.textContent).toContain('Second?');
    expect(document.activeElement).toBe(button('OK'));
    await click('OK');
    expect(b.answer()).toBe(true);
    expect(dialog()).toBeNull();
  });

  it('declines what is still waiting when the dialog goes away, and afterwards', async () => {
    const q = ask('Sure?');
    await settle();
    await act(async () => root.unmount());
    await settle();
    expect(q.answer()).toBe(false);
    const errors: unknown[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => errors.push(a);
    const later = ask('Again?');
    await settle();
    console.error = orig;
    expect(later.answer()).toBe(false);
    expect(errors.length).toBe(1);
    root = createRoot(container);
  });

  describe('over another dialog', () => {
    let below: Root;
    let belowEl: HTMLDivElement;
    const onCloseBelow = vi.fn();

    beforeEach(async () => {
      onCloseBelow.mockReset();
      belowEl = document.createElement('div');
      // Before the host's container in the DOM, as `main.tsx` draws the page before `ConfirmDialog`.
      document.body.insertBefore(belowEl, container);
      below = createRoot(belowEl);
      await act(async () =>
        below.render(createElement(Dialog, { title: 'Below', onClose: onCloseBelow }, createElement('button', null, 'Inner'))),
      );
    });
    afterEach(async () => {
      await act(async () => below.unmount());
      belowEl.remove();
    });

    it('takes the focus on OK, takes Escape for itself, and leaves the dialog below open', async () => {
      const q = ask('Sure?');
      await settle();
      expect(document.activeElement).toBe(button('OK'));
      await act(async () => {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(q.answer()).toBe(false);
      expect(onCloseBelow).not.toHaveBeenCalled();
      expect(belowEl.querySelector('[role="dialog"]')).not.toBeNull();
    });
  });

  it('puts the focus back on the button that was clicked when it fell to <body> (WebKit)', async () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    // WebKit: the click lands on the button without focusing it.
    trigger.click();
    await new Promise((r) => setTimeout(r, 5)); // the click's task is over, as after an `await`
    expect(document.activeElement).toBe(document.body);
    ask('Sure?');
    await settle();
    await click('Cancel');
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});

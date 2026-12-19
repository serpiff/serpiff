// @vitest-environment happy-dom
//
// `Footer` / `InFooterSlot` (Issue #743, docs/design.md §38「置き場所と作り」): drawn in place where
// nothing provides a slot, into the slot element when `App.tsx` does, and nowhere while the slot has
// not mounted yet.

import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Footer } from './Footer';
import { FooterSlotContext } from './footerSlotContext';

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

const footer = createElement(Footer, { left: createElement('span', null, 'L'), right: createElement('span', null, 'R') });

describe('Footer', () => {
  it('is drawn in place without a slot, with a left and a right area', () => {
    act(() => root.render(footer));
    const bar = container.querySelector('[role="contentinfo"]')!;
    expect(bar.children).toHaveLength(2);
    expect(bar.children[0].textContent).toBe('L');
    expect(bar.children[1].textContent).toBe('R');
  });

  it('is drawn into the slot element when there is one', () => {
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    act(() => root.render(createElement(FooterSlotContext.Provider, { value: slot }, footer)));
    expect(container.querySelector('[role="contentinfo"]')).toBeNull();
    expect(slot.querySelector('[role="contentinfo"]')).not.toBeNull();
    act(() => root.render(null));
    expect(slot.childElementCount).toBe(0); // nothing left behind: `:empty` hides the slot again
    slot.remove();
  });

  it('draws nothing while the slot has not mounted yet', () => {
    act(() => root.render(createElement(FooterSlotContext.Provider, { value: null }, footer)));
    expect(document.querySelector('[role="contentinfo"]')).toBeNull();
  });
});

describe('the footer and the toasts (docs/design.md §38)', () => {
  const html = document.documentElement;

  it('sets `data-footer` on <html> while mounted, which lifts the toast stack by --footer-height', () => {
    expect(html.hasAttribute('data-footer')).toBe(false);
    act(() => root.render(footer));
    expect(html.hasAttribute('data-footer')).toBe(true);
    act(() => root.render(null));
    expect(html.hasAttribute('data-footer')).toBe(false);
    const toast = readFileSync('src/components/Toast/Toast.module.css', 'utf8');
    expect(toast).toMatch(/:global\(html\[data-footer\]\)\s+\.stack\s*\{[^}]*bottom:\s*calc\(16px \+ env\(safe-area-inset-bottom\) \+ var\(--footer-height\)\)/);
    expect(toast).not.toContain(':has(');
    expect(readFileSync('src/components/DiffView/Footer.module.css', 'utf8')).toContain('height: var(--footer-height)');
    expect(readFileSync('src/index.css', 'utf8')).toContain('--footer-height: 26px');
  });

  it('keeps the attribute until the last of several mounted footers goes', () => {
    const other = document.createElement('div');
    document.body.appendChild(other);
    const otherRoot = createRoot(other);
    act(() => root.render(footer));
    act(() => otherRoot.render(footer));
    act(() => root.render(null));
    expect(html.hasAttribute('data-footer')).toBe(true);
    act(() => otherRoot.unmount());
    expect(html.hasAttribute('data-footer')).toBe(false);
    other.remove();
  });
});

describe('a narrow footer (docs/design.md §38)', () => {
  const block = (css: string, selector: string) =>
    [...css.matchAll(new RegExp(`(?:^|\\n)${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`, 'g'))].map((m) => m[1]).join('\n');

  it('clips the left rather than drawing it over the right, and only the branch names shrink', () => {
    const bar = readFileSync('src/components/DiffView/Footer.module.css', 'utf8');
    expect(block(bar, '.left')).toMatch(/min-width:\s*0/);
    expect(block(bar, '.left')).toMatch(/overflow:\s*hidden/);
    expect(block(bar, '.right')).toMatch(/flex-shrink:\s*0/);
    const left = readFileSync('src/components/DiffView/DiffFooterLeft.module.css', 'utf8');
    for (const kept of ['.sha', '.synced', '.faint', '.lspList', '.sep']) {
      expect(left, kept).toMatch(new RegExp(`${kept.replace('.', '\\.')}[^{]*\\{[^}]*flex-shrink:\\s*0`));
    }
    expect(block(left, '.base')).toMatch(/flex-shrink:\s*1/);
    expect(block(left, '.head')).toMatch(/flex-shrink:\s*3/);
  });
});

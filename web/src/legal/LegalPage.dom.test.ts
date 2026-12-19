// @vitest-environment happy-dom
//
// `legal.html`'s page: the document's text, plain links, and an unknown `?doc=`.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { LegalPage } from './LegalPage';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;

function render(doc: 'eula' | 'privacy' | null): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(createElement(LegalPage, { doc })));
  return container;
}

afterEach(() => {
  container?.remove();
  container = null;
});

describe('LegalPage', () => {
  it('draws the document', () => {
    expect(render('eula').querySelector('h1')?.textContent).toContain('使用許諾契約書');
  });

  it('draws the other document', () => {
    expect(render('privacy').querySelector('h1')?.textContent).toContain('プライバシーポリシー');
  });

  it('says so for an unknown document', () => {
    expect(render(null).textContent).toBe('Unknown document.');
  });

  it('leaves an external link as a plain anchor that a click does not intercept', () => {
    const c = render('privacy');
    const link = c.querySelector<HTMLAnchorElement>('a[href^="https://"]');
    expect(link).not.toBeNull();
    expect(link!.target).toBe('');
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    link!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});

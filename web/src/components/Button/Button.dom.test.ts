// @vitest-environment happy-dom
//
// The shared Button (docs/design.md §46): the type default, aria-disabled and busy
// not firing onClick, the ref, and (type-checked by `npm run typecheck`) the
// (variant, tone) pairs that are not allowed.

import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Button } from './Button';
import { ButtonRow } from './ButtonRow';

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

function render(node: Parameters<Root['render']>[0]) {
  act(() => root.render(node));
  return container.querySelector('button')!;
}

describe('Button', () => {
  it('defaults to type=button, secondary / neutral / md', () => {
    const b = render(createElement(Button, null, 'OK'));
    expect(b.type).toBe('button');
    expect(b.dataset.variant).toBe('secondary');
    expect(b.dataset.tone).toBe('neutral');
    expect(b.dataset.size).toBe('md');
  });

  it('defaults the tone of a primary to accent, and passes type=submit through', () => {
    const b = render(createElement(Button, { variant: 'primary', type: 'submit' }, 'Go'));
    expect(b.dataset.tone).toBe('accent');
    expect(b.type).toBe('submit');
  });

  it('has no focus-ring attribute by default, and focusRing="inside" sets it', () => {
    let b = render(createElement(Button, null, 'OK'));
    expect(b.hasAttribute('data-focus-ring')).toBe(false);
    b = render(createElement(Button, { focusRing: 'outside' }, 'OK'));
    expect(b.hasAttribute('data-focus-ring')).toBe(false);
    b = render(createElement(Button, { focusRing: 'inside' }, 'OK'));
    expect(b.dataset.focusRing).toBe('inside');
  });

  it('calls onClick, and not when aria-disabled', () => {
    const onClick = vi.fn();
    let b = render(createElement(Button, { onClick }, 'OK'));
    act(() => b.click());
    expect(onClick).toHaveBeenCalledTimes(1);
    b = render(createElement(Button, { onClick, 'aria-disabled': true }, 'OK'));
    act(() => b.click());
    expect(onClick).toHaveBeenCalledTimes(1);
    b = render(createElement(Button, { onClick, 'aria-disabled': 'true' }, 'OK'));
    act(() => b.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('busy: aria-busy, a spinner before the label, and no click', () => {
    const onClick = vi.fn();
    const b = render(createElement(Button, { onClick, busy: true }, 'Merging…'));
    expect(b.getAttribute('aria-busy')).toBe('true');
    expect(b.getAttribute('aria-disabled')).toBe('true');
    expect(b.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
    expect(b.textContent).toBe('Merging…');
    act(() => b.click());
    expect(onClick).not.toHaveBeenCalled();
  });

  it('passes the ref to the button and merges className', () => {
    const ref = createRef<HTMLButtonElement>();
    const b = render(createElement(Button, { ref, className: 'outer', title: 't' }, 'OK'));
    expect(ref.current).toBe(b);
    expect(b.classList.contains('outer')).toBe(true);
    expect(b.title).toBe('t');
  });

  it('rejects pairs that do not exist (checked by tsc)', () => {
    // @ts-expect-error link has no ok tone
    createElement(Button, { variant: 'link', tone: 'ok' });
    // @ts-expect-error secondary has no accent tone
    createElement(Button, { variant: 'secondary', tone: 'accent' });
    // @ts-expect-error secondary (the default variant) has no accent tone
    createElement(Button, { tone: 'accent' });
    // @ts-expect-error primary has no neutral tone
    createElement(Button, { variant: 'primary', tone: 'neutral' });
    expect(true).toBe(true);
  });
});

describe('ButtonRow', () => {
  it('puts start before the buttons, which keep their order', () => {
    render(
      createElement(
        ButtonRow,
        { start: createElement('span', { id: 'hint' }, 'hint'), className: 'm' },
        createElement(Button, null, 'Cancel'),
        createElement(Button, { variant: 'primary' }, 'Save'),
      ),
    );
    const row = container.firstElementChild!;
    expect(row.classList.contains('m')).toBe(true);
    expect(row.firstElementChild?.querySelector('#hint')).not.toBeNull();
    expect([...container.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Cancel', 'Save']);
  });
});

// @vitest-environment happy-dom
//
// `SignCell` (Issue #489, docs/design.md §2 "色覚への配慮" "記号"): a cell of
// its own, hidden from assistive tech, carrying the line's sign.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { SignCell } from './SignCell';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const containers: HTMLDivElement[] = [];
afterEach(() => {
  for (const c of containers.splice(0)) c.remove();
});

function mount(sign: '+' | '-' | '', side: 'left' | 'right' | 'unified'): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  act(() => createRoot(container).render(createElement(SignCell, { sign, side })));
  return container.firstElementChild as HTMLElement;
}

describe('SignCell', () => {
  it('shows the sign, aria-hidden, as its own cell', () => {
    const cell = mount('-', 'left');
    expect(cell.textContent).toBe('-');
    expect(cell.getAttribute('aria-hidden')).toBe('true');
  });

  it('renders a blank cell when there is no sign (a context line, an empty half)', () => {
    const cell = mount('', 'right');
    expect(cell.textContent).toBe('');
    expect(cell.getAttribute('aria-hidden')).toBe('true');
  });

  it('colours + and - differently', () => {
    expect(mount('+', 'unified').className).not.toBe(mount('-', 'unified').className);
  });
});

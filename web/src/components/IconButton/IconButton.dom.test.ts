// @vitest-environment happy-dom
//
// The shared IconButton / CloseButton (docs/design.md §51): label / title,
// the type default, pressed / stateInIcon, aria-disabled not firing onClick,
// the ref, and the CloseButton's default label and icon size.

import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { translate } from '../../i18n';
import { CloseButton } from './CloseButton';
import { IconButton } from './IconButton';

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

describe('IconButton', () => {
  it('uses label for aria-label and title, with type=button and the defaults', () => {
    const b = render(createElement(IconButton, { label: 'Refresh' }, 'x'));
    expect(b.getAttribute('aria-label')).toBe('Refresh');
    expect(b.title).toBe('Refresh');
    expect(b.type).toBe('button');
    expect(b.dataset.size).toBe('22');
    expect(b.dataset.frame).toBe('ghost');
    expect(b.dataset.tone).toBe('muted');
    expect(b.hasAttribute('aria-pressed')).toBe(false);
  });

  it('has no focus-ring attribute by default, and focusRing="inside" sets it', () => {
    let b = render(createElement(IconButton, { label: 'L' }, 'x'));
    expect(b.hasAttribute('data-focus-ring')).toBe(false);
    b = render(createElement(IconButton, { label: 'L', focusRing: 'outside' }, 'x'));
    expect(b.hasAttribute('data-focus-ring')).toBe(false);
    b = render(createElement(IconButton, { label: 'L', focusRing: 'inside' }, 'x'));
    expect(b.dataset.focusRing).toBe('inside');
  });

  it('title overrides only the tooltip', () => {
    const b = render(createElement(IconButton, { label: 'Refresh', title: 'Refresh (r)' }, 'x'));
    expect(b.getAttribute('aria-label')).toBe('Refresh');
    expect(b.title).toBe('Refresh (r)');
  });

  it('pressed sets aria-pressed and a background; false is still aria-pressed=false', () => {
    let b = render(createElement(IconButton, { label: 'L', pressed: true }, 'x'));
    expect(b.getAttribute('aria-pressed')).toBe('true');
    expect(b.dataset.pressed).toBe('true');
    b = render(createElement(IconButton, { label: 'L', pressed: false }, 'x'));
    expect(b.getAttribute('aria-pressed')).toBe('false');
    expect(b.dataset.pressed).toBeUndefined();
  });

  it('stateInIcon keeps aria-pressed but no background', () => {
    const b = render(createElement(IconButton, { label: 'L', pressed: true, stateInIcon: true }, 'x'));
    expect(b.getAttribute('aria-pressed')).toBe('true');
    expect(b.dataset.pressed).toBeUndefined();
  });

  it('calls onClick, and not when aria-disabled', () => {
    const onClick = vi.fn();
    let b = render(createElement(IconButton, { label: 'L', onClick }, 'x'));
    act(() => b.click());
    expect(onClick).toHaveBeenCalledTimes(1);
    b = render(createElement(IconButton, { label: 'L', onClick, 'aria-disabled': true }, 'x'));
    act(() => b.click());
    b = render(createElement(IconButton, { label: 'L', onClick, 'aria-disabled': 'true' }, 'x'));
    act(() => b.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('aria-disabled keeps the attribute and sets no disabled attribute', () => {
    const b = render(createElement(IconButton, { label: 'L', 'aria-disabled': true }, 'x'));
    expect(b.getAttribute('aria-disabled')).toBe('true');
    expect(b.disabled).toBe(false);
  });

  it('passes a caller aria-pressed through when pressed is not given', () => {
    const b = render(createElement(IconButton, { label: 'L', 'aria-pressed': true }, 'x'));
    expect(b.getAttribute('aria-pressed')).toBe('true');
    expect(b.dataset.pressed).toBeUndefined();
  });

  it('rejects sizes, a missing label and stateInIcon without pressed (checked by tsc)', () => {
    // @ts-expect-error 18 is not a size
    createElement(IconButton, { label: 'L', size: 18 });
    // @ts-expect-error label is required
    createElement(IconButton, {});
    // @ts-expect-error stateInIcon needs pressed
    createElement(IconButton, { label: 'L', stateInIcon: true });
    expect(true).toBe(true);
  });

  it('passes the ref, className, data-* and other attributes through', () => {
    const ref = createRef<HTMLButtonElement>();
    const b = render(
      createElement(
        IconButton,
        { label: 'L', ref, className: 'outer', tabIndex: -1, type: 'submit', ...{ 'data-x': '1' } },
        'x',
      ),
    );
    expect(ref.current).toBe(b);
    expect(b.classList.contains('outer')).toBe(true);
    expect(b.dataset.x).toBe('1');
    expect(b.tabIndex).toBe(-1);
    expect(b.type).toBe('submit');
  });
});

describe('CloseButton', () => {
  it('defaults the label to common.close and draws a CloseIcon of 10px at 22', () => {
    const b = render(createElement(CloseButton));
    expect(b.getAttribute('aria-label')).toBe(translate('en', 'common.close'));
    expect(b.title).toBe(b.getAttribute('aria-label'));
    expect(b.querySelector('svg')?.getAttribute('width')).toBe('10');
  });

  it('passes focusRing through', () => {
    expect(render(createElement(CloseButton)).hasAttribute('data-focus-ring')).toBe(false);
    expect(render(createElement(CloseButton, { focusRing: 'inside' })).dataset.focusRing).toBe('inside');
  });

  it('draws 10px at 20 and 11px at 24', () => {
    expect(render(createElement(CloseButton, { size: 20 })).querySelector('svg')?.getAttribute('width')).toBe('10');
    expect(render(createElement(CloseButton, { size: 24 })).querySelector('svg')?.getAttribute('width')).toBe('11');
  });

  it('picks the icon size by the button size, and passes the other props through', () => {
    const onClick = vi.fn();
    const b = render(createElement(CloseButton, { size: 16, label: 'Dismiss', tone: 'danger', onClick }));
    expect(b.getAttribute('aria-label')).toBe('Dismiss');
    expect(b.dataset.size).toBe('16');
    expect(b.dataset.tone).toBe('danger');
    expect(b.querySelector('svg')?.getAttribute('width')).toBe('8');
    act(() => b.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

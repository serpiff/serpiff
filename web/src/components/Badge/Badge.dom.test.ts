// @vitest-environment happy-dom
//
// The shared Badge (docs/design.md §53): look / tone / mono come out as data attributes, `className`
// is added beside the badge's own class, and the other span props pass through.

import { act, createElement } from 'react';
import type { ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Badge } from './Badge';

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

/** `children` goes as the third argument (the lint rule against a `children` prop), so the props lack it. */
const el = (props: Omit<ComponentProps<typeof Badge>, 'children'>, text: string) =>
  createElement(Badge, props as ComponentProps<typeof Badge>, text);
const badge = () => container.firstElementChild as HTMLElement;

describe('Badge', () => {
  it('is a span with its text, and an outline carries its tone', () => {
    act(() => root.render(el({ look: 'outline', tone: 'danger' }, 'Link')));
    expect(badge().tagName).toBe('SPAN');
    expect(badge().textContent).toBe('Link');
    expect(badge().dataset.look).toBe('outline');
    expect(badge().dataset.tone).toBe('danger');
    expect(badge().dataset.mono).toBeUndefined();
  });

  it('a soft badge has no tone, and mono is flagged', () => {
    act(() => root.render(el({ look: 'soft', mono: true }, 'base')));
    expect(badge().dataset.look).toBe('soft');
    expect(badge().dataset.tone).toBeUndefined();
    expect(badge().dataset.mono).toBe('true');
  });

  it('adds className beside its own class', () => {
    act(() => root.render(el({ look: 'soft', className: 'outer' }, 'x')));
    expect(badge().classList.contains('outer')).toBe(true);
    expect(badge().className).toContain('badge');
    act(() => root.render(el({ look: 'soft' }, 'x')));
    expect(badge().className).toContain('badge');
    expect(badge().classList.contains('outer')).toBe(false);
  });

  it('passes title, aria-* and role to the span', () => {
    act(() =>
      root.render(
        el({
          look: 'outline',
          tone: 'muted',
          title: 'T',
          'aria-hidden': true,
          role: 'note',
        }, 'x'),
      ),
    );
    expect(badge().title).toBe('T');
    expect(badge().getAttribute('aria-hidden')).toBe('true');
    expect(badge().getAttribute('role')).toBe('note');
  });
});

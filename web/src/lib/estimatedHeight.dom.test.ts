// @vitest-environment happy-dom

import { describe, expect, it } from 'vitest';

import { ESTIMATED_HEIGHT_ATTR, findEstimatedMarker } from './estimatedHeight';

const html = (s: string) => {
  const d = document.createElement('div');
  d.innerHTML = s;
  return d.firstElementChild as HTMLElement;
};

describe('findEstimatedMarker', () => {
  it('returns the root itself for a shell', () => {
    const root = html(`<div ${ESTIMATED_HEIGHT_ATTR}=""></div>`);
    expect(findEstimatedMarker(root)).toBe(root);
  });

  it('finds a placeholder inside the body wrapper', () => {
    const root = html(`<div><header></header><div><div ${ESTIMATED_HEIGHT_ATTR}="" id="p"></div></div></div>`);
    expect(findEstimatedMarker(root)?.id).toBe('p');
  });

  it('returns null for a real section, and does not walk deep into it', () => {
    const root = html(`<div><div><div><div><div ${ESTIMATED_HEIGHT_ATTR}=""></div></div></div></div></div>`);
    expect(findEstimatedMarker(root)).toBeNull();
    expect(findEstimatedMarker(html('<div><div><div>x</div></div></div>'))).toBeNull();
  });
});

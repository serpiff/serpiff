import { describe, expect, it } from 'vitest';

import { fixMermaidSvgRootSize } from './mermaid';

describe('fixMermaidSvgRootSize (M4 #128, docs/design.md §19 "mermaid" d2)', () => {
  it('replaces width="100%" and drops the max-width style with explicit px width/height from viewBox', () => {
    const svg = '<svg id="x" width="100%" style="max-width: 320.5px;" viewBox="0 0 320.5 120" xmlns="http://www.w3.org/2000/svg"><g></g></svg>';
    const result = fixMermaidSvgRootSize(svg);
    expect(result.width).toBe(320.5);
    expect(result.height).toBe(120);
    expect(result.svg).toContain('width="320.5"');
    expect(result.svg).toContain('height="120"');
    expect(result.svg).not.toContain('style=');
    expect(result.svg).not.toContain('width="100%"');
    // Everything after the root tag (the actual diagram markup) is left
    // untouched — this is surgery on the root tag only.
    expect(result.svg).toContain('<g></g></svg>');
    // `id`/`xmlns` (attributes this function has no opinion about) survive.
    expect(result.svg).toContain('id="x"');
    expect(result.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
  });

  it('handles a viewBox with a non-zero origin (min-x/min-y)', () => {
    const svg = '<svg viewBox="-8 -4 100 50"></svg>';
    const result = fixMermaidSvgRootSize(svg);
    expect(result.width).toBe(100);
    expect(result.height).toBe(50);
  });

  it('works when width/height/style are absent from the root tag entirely', () => {
    const svg = '<svg viewBox="0 0 10 20"><rect/></svg>';
    const result = fixMermaidSvgRootSize(svg);
    expect(result.svg).toBe('<svg width="10" height="20" viewBox="0 0 10 20"><rect/></svg>');
  });

  it('throws when there is no <svg> root at all', () => {
    expect(() => fixMermaidSvgRootSize('<div>not svg</div>')).toThrow();
  });

  it('throws when the root has no viewBox', () => {
    expect(() => fixMermaidSvgRootSize('<svg width="10" height="20"></svg>')).toThrow();
  });

  it('throws on a degenerate (zero-size) viewBox', () => {
    expect(() => fixMermaidSvgRootSize('<svg viewBox="0 0 0 0"></svg>')).toThrow();
  });
});

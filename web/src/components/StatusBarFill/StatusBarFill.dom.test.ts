// @vitest-environment happy-dom
//
// The invisible top band (docs/design.md §95): iOS 27 judges it by the CSS, so the rule must keep it fixed, tall enough and not hidden;
// happy-dom applies no stylesheet, so the rule is read from the file.

import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { StatusBarFill } from './StatusBarFill';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('StatusBarFill', () => {
  const rule = readFileSync('src/components/StatusBarFill/StatusBarFill.module.css', 'utf8').match(/\.fill \{([^}]*)\}/)![1]!;
  it('is a fixed band at the top edge, over 10px, painting only where there is text (so nothing)', () => {
    expect(rule).toMatch(/position: fixed/);
    expect(rule).toMatch(/top: 0;/);
    expect(Number(rule.match(/height: (\d+)px/)![1])).toBeGreaterThan(10);
    expect(rule).toMatch(/(^|[^-])background-clip: text/);
    expect(rule).toMatch(/-webkit-background-clip: text/);
    expect(rule).toMatch(/pointer-events: none/);
    expect(rule).toMatch(/background-color: var\(--panel-bg\)/);
  });
  it('is not hidden by opacity, visibility or display (iOS would drop it from its decision)', () => {
    expect(rule).not.toMatch(/\b(opacity|visibility|display)\s*:/);
  });
  it('is in the DOM, hidden from assistive technology, with no text', () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    act(() => root.render(createElement(StatusBarFill)));
    const el = container.querySelector('[data-status-bar-fill]')!;
    expect(el.getAttribute('aria-hidden')).toBe('true');
    expect(el.textContent).toBe('');
    act(() => root.unmount());
  });
  it('is drawn once at the top of main.tsx, outside the gates', () => {
    const main = readFileSync('src/main.tsx', 'utf8');
    expect(main.indexOf('<StatusBarFill />')).toBeGreaterThan(-1);
    expect(main.indexOf('<StatusBarFill />')).toBeLessThan(main.indexOf('<RemoteGate>'));
  });
});

// docs/design.md §7 "テーマ": `resolveTheme` is the one place the
// three-way `ThemePreference` ('system' | 'light' | 'dark') turns into the
// actual `Theme` ('light' | 'dark') everything else renders — exercised
// directly here since it's a plain function, unlike `useTheme`/`useOsTheme`
// (React hooks, and this suite runs under `environment: 'node'`, no DOM).

import { describe, expect, it } from 'vitest';

import { resolveTheme } from './theme';

describe('resolveTheme', () => {
  it("passes 'light' through regardless of the OS theme", () => {
    expect(resolveTheme('light', 'light')).toBe('light');
    expect(resolveTheme('light', 'dark')).toBe('light');
  });

  it("passes 'dark' through regardless of the OS theme", () => {
    expect(resolveTheme('dark', 'light')).toBe('dark');
    expect(resolveTheme('dark', 'dark')).toBe('dark');
  });

  it("defers to the OS theme for 'system'", () => {
    expect(resolveTheme('system', 'light')).toBe('light');
    expect(resolveTheme('system', 'dark')).toBe('dark');
  });

  it('defaults osTheme to the current (DOM-less, so light) OS reading when omitted', () => {
    // No `window`/`matchMedia` under this suite's `environment: 'node'` —
    // `getOsTheme()`'s own fallback is 'light', so 'system' resolves to
    // 'light' here without a second argument.
    expect(resolveTheme('system')).toBe('light');
  });
});

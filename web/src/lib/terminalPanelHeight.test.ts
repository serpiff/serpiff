import { describe, expect, it } from 'vitest';

import {
  clampTerminalHeight,
  DEFAULT_TERMINAL_HEIGHT,
  MAX_TERMINAL_HEIGHT,
  MIN_TERMINAL_HEIGHT,
  shortenPathStart,
} from './terminalPanelHeight';

describe('clampTerminalHeight', () => {
  it('clamps to the limits and replaces garbage with the default', () => {
    expect(clampTerminalHeight(10)).toBe(MIN_TERMINAL_HEIGHT);
    expect(clampTerminalHeight(5000)).toBe(MAX_TERMINAL_HEIGHT);
    expect(clampTerminalHeight(333)).toBe(333);
    expect(clampTerminalHeight(Number.NaN)).toBe(DEFAULT_TERMINAL_HEIGHT);
    expect(clampTerminalHeight(undefined as unknown as number)).toBe(DEFAULT_TERMINAL_HEIGHT);
  });
});

describe('shortenPathStart', () => {
  it('leaves a short path alone', () => {
    expect(shortenPathStart('/a/b', 40)).toBe('/a/b');
  });

  it('drops the start of a long path, at a slash when possible', () => {
    expect(shortenPathStart('/Users/noi/.local/share/serpiff/worktrees/serpiff-42', 30)).toBe(
      '…/serpiff/worktrees/serpiff-42',
    );
  });

  it('cuts mid-segment when there is no slash close to the cut', () => {
    const out = shortenPathStart('/' + 'x'.repeat(60), 20);
    expect(out.length).toBe(20);
    expect(out.startsWith('…')).toBe(true);
  });
});

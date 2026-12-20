import { describe, expect, it, vi } from 'vitest';

import { openExternal } from './externalLink';

describe('openExternal', () => {
  it('assigns the current window when running inside the app', () => {
    const assign = vi.fn();
    const openTab = vi.fn();
    const outcome = openExternal('https://example.com', true, { assign, openTab });
    expect(outcome).toBe('app-navigation');
    expect(assign).toHaveBeenCalledWith('https://example.com');
    expect(openTab).not.toHaveBeenCalled();
  });

  it('opens a new tab when NOT running inside the app', () => {
    const assign = vi.fn();
    const openTab = vi.fn();
    const outcome = openExternal('https://example.com', false, { assign, openTab });
    expect(outcome).toBe('new-tab');
    expect(openTab).toHaveBeenCalledWith('https://example.com');
    expect(assign).not.toHaveBeenCalled();
  });

  it('passes the href through unmodified', () => {
    const assign = vi.fn();
    const openTab = vi.fn();
    openExternal('https://example.com/a/b?c=1#d', true, { assign, openTab });
    openExternal('https://example.com/a/b?c=1#d', false, { assign, openTab });
    expect(assign).toHaveBeenCalledWith('https://example.com/a/b?c=1#d');
    expect(openTab).toHaveBeenCalledWith('https://example.com/a/b?c=1#d');
  });
});

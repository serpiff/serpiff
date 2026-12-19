import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CAPABILITIES, can, type CapabilityKey } from './capabilities';
import { isRemoteBlockedPath } from './remoteAccess';
import { resetReviewOnlyForTest } from './reviewOnly';

const entries = Object.entries(CAPABILITIES) as [CapabilityKey, (typeof CAPABILITIES)[CapabilityKey]][];

afterEach(() => {
  vi.unstubAllGlobals();
  resetReviewOnlyForTest();
});

// Withdrawn by policy with no request of their own to name: a message of the chat's WebSocket that the server refuses from outside (attachments, rewind),
// Open in Review, whose request (a PR session) the outward listener serves, and the Develop rail's PR panels, which read what Review's reads do.
const NO_API = new Set<CapabilityKey>(['chatAttach', 'chatRewind', 'developOpenInReview', 'developRail']);

describe('the capability table and the remote allowlist', () => {
  it('has at least one API for each capability hidden from outside, and every one is blocked by isRemoteBlockedPath', () => {
    for (const [key, c] of entries) {
      if (!c.hideRemote) continue;
      if (NO_API.has(key)) {
        expect(c.api, key).toEqual([]);
        continue;
      }
      expect(c.api.length, key).toBeGreaterThan(0);
      for (const { method, path } of c.api) expect(isRemoteBlockedPath(path, method), `${key}: ${method} ${path}`).toBe(true);
    }
  });

  it('lists no blocked API for a capability that stays on a remote page', () => {
    for (const [key, c] of entries) {
      if (c.hideRemote) continue;
      for (const { method, path } of c.api) expect(isRemoteBlockedPath(path, method), `${key}: ${method} ${path}`).toBe(false);
    }
  });

  it('withdraws what the Develop screen does not offer from outside (§98)', () => {
    for (const key of ['developTerminal', 'developCreate', 'developDelete', 'developChats', 'developReorder', 'bots', 'chatAttach', 'voiceInput', 'chatRewind', 'developRail', 'merge', 'usageFooter', 'keepAwake', 'developSettings'] as const) {
      expect(CAPABILITIES[key].hideRemote, key).toBe(true);
      expect(CAPABILITIES[key].hideNarrow, key).toBe(true);
    }
  });
});

describe('can', () => {
  // `selectIsNarrow` asks `isApp()`, which looks at `window` (a browser has no Tauri bridge).
  beforeEach(() => vi.stubGlobal('window', {}));
  const wide = { windowWidth: 1920 };
  const narrow = { windowWidth: 390 };
  const remote = () => vi.stubGlobal('location', { hostname: 'mac.tail1234.ts.net' });

  it('offers everything on a wide local page', () => {
    for (const [key] of entries) expect(can(key, wide), key).toBe(true);
  });

  it('hides hideNarrow capabilities on the narrow screen only', () => {
    expect(can('merge', narrow)).toBe(false);
    expect(can('deleteComment', narrow)).toBe(true);
    expect(can('codeNavigation', narrow)).toBe(true);
    expect(can('settingsPopover', narrow)).toBe(false);
    expect(can('locateClone', narrow)).toBe(false);
  });

  it('hides hideRemote capabilities on a remote page, whatever the width', () => {
    remote();
    expect(can('merge', wide)).toBe(false);
    expect(can('deleteComment', wide)).toBe(false);
    expect(can('settingsPopover', wide)).toBe(true);
    expect(can('commitsView', wide)).toBe(true);
  });

  it('keeps Develop on a remote page, and withdraws what the Develop screen does not offer there (§98)', () => {
    remote();
    expect(can('developMode', wide)).toBe(true);
    expect(can('developStatusRead', wide)).toBe(true);
    // The narrow screen has its own Develop (§98).
    expect(can('developMode', narrow)).toBe(true);
    expect(can('developStatusRead', narrow)).toBe(true);
    expect(can('developTerminal', wide)).toBe(false);
    expect(can('botsRead', wide)).toBe(false);
    expect(can('usageFooter', wide)).toBe(false);
    expect(can('keepAwake', wide)).toBe(false);
  });

  it('offers Develop on the narrow screen of the Mac\'s own browser, with the default-branch rows, and withdraws the rest', () => {
    expect(can('developMode', narrow)).toBe(true);
    expect(can('developSessionlessRow', narrow)).toBe(true);
    for (const key of ['developTerminal', 'developCreate', 'developDelete', 'developChats', 'developReorder', 'bots', 'chatAttach', 'voiceInput', 'chatRewind', 'developRail', 'usageFooter', 'keepAwake', 'developSettings', 'developOpenInReview'] as const) {
      expect(can(key, narrow), key).toBe(false);
    }
  });

  it('hides when both apply', () => {
    remote();
    expect(can('merge', narrow)).toBe(false);
    expect(can('deleteComment', narrow)).toBe(false);
  });
});

describe('the Review-only page (§107)', () => {
  beforeEach(() => vi.stubGlobal('window', {}));
  const wide = { windowWidth: 1920 };
  const narrow = { windowWidth: 390 };
  const HIDDEN = ['developMode', 'openInDevelop', 'developBell', 'openBridge', 'cliErrors', 'whatsNew'] as const;

  it('hides the ways into Develop and what only the app window may take', () => {
    resetReviewOnlyForTest(true);
    for (const key of HIDDEN) {
      expect(can(key, wide), key).toBe(false);
      expect(can(key, narrow), key).toBe(false);
    }
  });

  it('marks exactly those in the table, and nothing else is hidden by it', () => {
    resetReviewOnlyForTest(true);
    const hidden = entries.filter(([, c]) => c.hideReviewOnly).map(([k]) => k).sort();
    expect(hidden).toEqual([...HIDDEN].sort());
    for (const [key] of entries) if (!(HIDDEN as readonly string[]).includes(key)) expect(can(key, wide), key).toBe(true);
  });

  it('offers the Develop bell as before elsewhere: the narrow screen and a remote page too', () => {
    resetReviewOnlyForTest(false);
    expect(can('developBell', narrow)).toBe(true);
    vi.stubGlobal('location', { hostname: 'mac.tail1234.ts.net' });
    expect(can('developBell', wide)).toBe(true);
    expect(can('developMode', wide)).toBe(true);
  });

  it('does not change a normal page', () => {
    resetReviewOnlyForTest(false);
    for (const key of HIDDEN) expect(can(key, wide), key).toBe(true);
  });
});

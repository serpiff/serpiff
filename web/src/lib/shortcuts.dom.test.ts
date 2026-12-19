// @vitest-environment happy-dom
//
// `visibleShortcuts` (docs/design.md §17 「メニュー」): the menu-owned ⌘W entry
// shows in the macOS app only.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ mac: false, app: false }));
vi.mock('./platform', () => ({
  get isMac() {
    return state.mac;
  },
}));
vi.mock('./tauri', () => ({ isApp: () => state.app }));

import { visibleShortcuts } from './shortcuts';

const hasCloseSession = () => visibleShortcuts().some((s) => s.description === 'common.closeSession');

beforeEach(() => {
  state.mac = false;
  state.app = false;
});

describe('visibleShortcuts', () => {
  it('hides Close session in a browser, on any OS', () => {
    expect(hasCloseSession()).toBe(false);
    state.mac = true;
    expect(hasCloseSession()).toBe(false);
  });

  it('hides it in the app off macOS, where there is no menu', () => {
    state.app = true;
    expect(hasCloseSession()).toBe(false);
  });

  it('shows ⌘W in the macOS app', () => {
    state.mac = true;
    state.app = true;
    expect(visibleShortcuts().find((s) => s.description === 'common.closeSession')?.keys).toEqual(['⌘W']);
  });
});

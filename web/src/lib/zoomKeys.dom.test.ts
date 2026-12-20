// @vitest-environment happy-dom
//
// The zoom-in keys the Windows menu cannot match, which the page hands to the app (docs/design.md §57, §109).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setInputBlocked } from './inputBlock';
import { isZoomInKey, startZoomKeys } from './zoomKeys';

let app = true;
let mac = false;
vi.mock('./tauri', () => ({ isApp: () => app }));
vi.mock('./platform', () => ({
  get isMac() {
    return mac;
  },
}));

const invoke = vi.fn<(cmd: string) => Promise<unknown>>();
vi.mock('@tauri-apps/api/core', () => ({ invoke: (cmd: string) => invoke(cmd) }));

const key = (init: KeyboardEventInit) => {
  const e = new KeyboardEvent('keydown', { cancelable: true, bubbles: true, ...init });
  window.dispatchEvent(e);
  return e;
};

let stop: (() => void) | undefined;
beforeEach(() => {
  app = true;
  mac = false;
  invoke.mockReset();
  invoke.mockResolvedValue(undefined);
});
afterEach(() => {
  stop?.();
  stop = undefined;
  setInputBlocked(false);
});

describe('isZoomInKey', () => {
  const base = { ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, code: 'KeyX' };
  it('is Ctrl with + or =', () => {
    // US Ctrl+Shift+= and JIS Ctrl+Shift+; give `+`; JIS Ctrl+Shift+- gives `=` on the Minus key.
    expect(isZoomInKey({ ...base, key: '+', code: 'Equal', shiftKey: true })).toBe(true);
    expect(isZoomInKey({ ...base, key: '+', code: 'Semicolon', shiftKey: true })).toBe(true);
    expect(isZoomInKey({ ...base, key: '=', code: 'Minus', shiftKey: true })).toBe(true);
  });
  it('is not the = key the menu accelerator already matches', () => {
    expect(isZoomInKey({ ...base, key: '=', code: 'Equal' })).toBe(false);
  });
  it('is not other keys, nor without Ctrl, nor with Alt or Meta', () => {
    expect(isZoomInKey({ ...base, key: '-' })).toBe(false);
    expect(isZoomInKey({ ...base, key: '0' })).toBe(false);
    expect(isZoomInKey({ ...base, ctrlKey: false, key: '+' })).toBe(false);
    expect(isZoomInKey({ ...base, altKey: true, key: '+' })).toBe(false);
    expect(isZoomInKey({ ...base, metaKey: true, key: '+' })).toBe(false);
  });
});

describe('startZoomKeys', () => {
  it('asks the app to zoom in on Ctrl++ and keeps the browser from also zooming', async () => {
    stop = startZoomKeys();
    const e = key({ key: '+', ctrlKey: true, shiftKey: true });
    expect(e.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('zoom_in'));
  });

  it('also takes the = a JIS keyboard types with Shift+-', async () => {
    stop = startZoomKeys();
    key({ key: '=', ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  });

  it('leaves other keys alone', () => {
    stop = startZoomKeys();
    expect(key({ key: 'a', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(key({ key: '+' }).defaultPrevented).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does nothing under the loading overlay', () => {
    stop = startZoomKeys();
    setInputBlocked(true);
    expect(key({ key: '+', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('listens to nothing in a browser or on macOS, and stops when told', () => {
    app = false;
    stop = startZoomKeys();
    expect(key({ key: '+', ctrlKey: true }).defaultPrevented).toBe(false);
    stop();
    app = true;
    mac = true;
    stop = startZoomKeys();
    expect(key({ key: '+', ctrlKey: true }).defaultPrevented).toBe(false);
    stop();
    mac = false;
    stop = startZoomKeys();
    stop();
    expect(key({ key: '+', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });
});

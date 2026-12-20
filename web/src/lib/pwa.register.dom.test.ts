// @vitest-environment happy-dom
//
// `registerServiceWorker` (docs/design.md §90 「SW を入れる場所」): only in a production build, outside the app, after the load.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let app = false;
vi.mock('./tauri', () => ({ isApp: () => app }));

import { registerServiceWorker } from './pwa';

const register = vi.fn<(url: string) => Promise<unknown>>();

beforeEach(() => {
  app = false;
  register.mockReset().mockResolvedValue({});
  vi.stubEnv('PROD', true);
  Object.defineProperty(navigator, 'serviceWorker', { value: { register }, configurable: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'serviceWorker');
});

describe('registerServiceWorker', () => {
  it('registers /sw.js at once when the page has loaded', () => {
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('complete');
    registerServiceWorker();
    expect(register).toHaveBeenCalledExactlyOnceWith('/sw.js');
  });

  it('waits for the load event while the page is loading', () => {
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
    registerServiceWorker();
    expect(register).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('load'));
    expect(register).toHaveBeenCalledExactlyOnceWith('/sw.js');
  });

  it('does nothing in the app', () => {
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('complete');
    app = true;
    registerServiceWorker();
    expect(register).not.toHaveBeenCalled();
  });

  it('does nothing in the dev server', () => {
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('complete');
    vi.stubEnv('PROD', false);
    registerServiceWorker();
    expect(register).not.toHaveBeenCalled();
  });

  it('only logs a failed registration', async () => {
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('complete');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    register.mockRejectedValue(new Error('no'));
    registerServiceWorker();
    await Promise.resolve();
    await Promise.resolve();
    expect(warn).toHaveBeenCalled();
  });
});

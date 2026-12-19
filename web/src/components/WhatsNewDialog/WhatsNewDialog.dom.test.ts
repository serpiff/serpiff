// @vitest-environment happy-dom
//
// The what's-new dialog (docs/design.md §17 「更新の後の変更点の表示」): asks once at mount, shows the
// version's section of the language's changelog, nothing for 404 / 204 / failures / no section, closes with
// Esc and the buttons, and Star / the full-changelog link go to the system browser.
// Raw `createRoot` setup like `CliErrorsDialog.dom.test.ts`; the changelog texts are replaced.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import { setInputBlocked } from '../../lib/inputBlock';
import { useAppStore } from '../../store';
import { HelpOverlay } from '../HelpOverlay/HelpOverlay';
import { WhatsNewDialog } from './WhatsNewDialog';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
}));

vi.mock('../../lib/changelogText', () => ({
  CHANGELOG_TEXTS: {
    en: '# Changelog\n\n## [0.2.7] - 2026-10-21\n\n### Added\n\n- English item. [site](https://serpiff.com/) [mail](mailto:a@example.com) [ref][r]\n\n## [0.2.6]\n\n- Old.\n\n[r]: https://serpiff.com/ref\n',
    ja: '# 変更履歴\n\n## [0.2.7] - 2026-10-21\n\n### 追加\n\n- 日本語の項目\n\n## [0.2.6]\n\n- 古い\n',
  },
}));

const openExternal = vi.fn<(url: string, inApp: boolean) => void>();
vi.mock('../../lib/externalLink', () => ({
  openExternal: (url: string, inApp: boolean) => openExternal(url, inApp),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

// What `GET /api/whats-new` answers, in order (the last one repeats); `/api/language` answers `language`.
let whatsNewAnswers: Array<() => Promise<unknown>> = [];
let language: 'en' | 'ja' | 'fail' | 'never' = 'en';
function answers(...list: Array<unknown>) {
  whatsNewAnswers = list.map((v) => () => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v)));
}

async function mount(strict = false) {
  await act(async () => {
    const el = createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, createElement(WhatsNewDialog));
    root.render(strict ? createElement(StrictMode, null, el) : el);
  });
  await flush();
}

const dialog = () => container.querySelector('[role="dialog"]');
// The Close button at the bottom (by its text) and the × at the top (by its label).
const button = (name: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === name)!;
const crossButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
const link = (text: string) => [...container.querySelectorAll('a')].find((a) => a.textContent?.includes(text))!;

beforeEach(() => {
  apiGet.mockReset();
  language = 'en';
  whatsNewAnswers = [];
  apiGet.mockImplementation((path) => {
    if (path === '/api/language') {
      if (language === 'never') return new Promise(() => {});
      return language === 'fail' ? Promise.reject(new ApiError(500, 'x')) : Promise.resolve({ language });
    }
    const next = whatsNewAnswers.length > 1 ? whatsNewAnswers.shift()! : whatsNewAnswers[0]!;
    return next();
  });
  openExternal.mockReset();
  useAppStore.setState({ language: 'en', cliErrors: [], helpOpen: false, reviewRequestsOpen: false, whatsNewOpen: false });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setInputBlocked(false);
  useAppStore.setState({ language: 'en' });
});

describe('WhatsNewDialog', () => {
  it('shows the English section with the title, in English', async () => {
    answers({ version: '0.2.7' });
    await mount();
    expect(apiGet).toHaveBeenCalledWith('/api/whats-new');
    expect(dialog()!.textContent).toContain("What's new in serpiff 0.2.7");
    expect(dialog()!.textContent).toContain('English item.');
    expect(dialog()!.textContent).not.toContain('Old.');
    expect(container.querySelector('h3')!.textContent).toBe('Added');
    expect(link('Full changelog').getAttribute('href')).toBe(
      'https://github.com/serpiff/serpiff/blob/main/CHANGELOG.md',
    );
  });

  it('shows the Japanese section with the Japanese title and link', async () => {
    language = 'ja';
    answers({ version: '0.2.7' });
    await mount();
    expect(dialog()!.textContent).toContain('serpiff 0.2.7の変更点');
    expect(dialog()!.textContent).toContain('日本語の項目');
    expect(dialog()!.textContent).not.toContain('English item.');
    expect(link('すべての変更履歴').getAttribute('href')).toBe(
      'https://github.com/serpiff/serpiff/blob/main/CHANGELOG-ja.md',
    );
    // Star's words stay English in Japanese.
    expect(link('Give us a star!')).toBeTruthy();
  });

  it('shows nothing when the changelog has no section for the version', async () => {
    answers({ version: '9.9.9' });
    await mount();
    expect(dialog()).toBeNull();
  });

  it.each([
    ['404', () => answers(new ApiError(404, 'not running in the app'))],
    ['204', () => answers(undefined)],
    ['a network failure', () => answers(new ApiError(0, 'network error'))],
    ['a reply of the wrong shape', () => answers({ version: 7 })],
    ['an empty version', () => answers({ version: '' })],
  ])('shows nothing for %s', async (_name, arrange) => {
    arrange();
    const warn = vi.spyOn(console, 'warn');
    await mount();
    expect(dialog()).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('keeps the first answer when StrictMode asks twice and the second is 204', async () => {
    answers({ version: '0.2.7' }, undefined);
    await mount(true);
    expect(dialog()).not.toBeNull();
  });

  it('shows nothing until the language is known, and shows it anyway when the read fails', async () => {
    language = 'never';
    answers({ version: '0.2.7' });
    await mount();
    expect(dialog()).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    language = 'fail';
    await mount();
    expect(dialog()!.textContent).toContain("What's new in serpiff 0.2.7");
  });

  it('marks itself open in the store while shown, and not after it closes', async () => {
    answers({ version: '0.2.7' });
    await mount();
    expect(useAppStore.getState().whatsNewOpen).toBe(true);
    await act(async () => button('Close').click());
    expect(useAppStore.getState().whatsNewOpen).toBe(false);
  });

  it('leaves Escape and Tab to a dialog above it (the serp errors), and keeps focus off Close then', async () => {
    const above = document.createElement('button');
    document.body.appendChild(above);
    above.focus();
    answers({ version: '0.2.7' });
    await act(async () => useAppStore.setState({ cliErrors: [{ target: '/a', message: 'x' }] }));
    await mount();
    expect(document.activeElement).toBe(above);
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(tab);
    });
    expect(tab.defaultPrevented).toBe(false);
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(esc);
    });
    expect(esc.defaultPrevented).toBe(false);
    expect(dialog()).not.toBeNull();
    // The one above closes: this one takes the keys and focus.
    await act(async () => useAppStore.setState({ cliErrors: [] }));
    expect(document.activeElement).toBe(button('Close'));
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(dialog()).toBeNull();
    above.remove();
  });

  it('leaves Escape and Tab to an aria-modal element drawn after it that the store does not know', async () => {
    answers({ version: '0.2.7' });
    await mount();
    const cover = document.createElement('div');
    cover.setAttribute('aria-modal', 'true');
    document.body.appendChild(cover);
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(tab);
      document.dispatchEvent(esc);
    });
    expect(tab.defaultPrevented).toBe(false);
    expect(esc.defaultPrevented).toBe(false);
    expect(dialog()).not.toBeNull();
    cover.remove();
  });

  it('leaves Escape to Help, which a menu can open over it', async () => {
    answers({ version: '0.2.7' });
    await mount();
    await act(async () => useAppStore.setState({ helpOpen: true }));
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(esc);
    });
    expect(esc.defaultPrevented).toBe(false);
    expect(dialog()).not.toBeNull();
    await act(async () => useAppStore.setState({ helpOpen: false }));
  });

  it('leaves Escape to a header button\'s confirmation opened over it', async () => {
    answers({ version: '0.2.7' });
    await mount();
    await act(async () => useAppStore.setState({ prActionRequest: { sessionId: 1, action: 'close' } }));
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(esc);
    });
    expect(esc.defaultPrevented).toBe(false);
    expect(dialog()).not.toBeNull();
    await act(async () => useAppStore.setState({ prActionRequest: null }));
  });

  it('Help opened over it (drawn after it, as in App) takes the focus and the Escape, and it stays', async () => {
    answers({ version: '0.2.7' });
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
          createElement(WhatsNewDialog),
          createElement(HelpOverlay),
        ),
      );
    });
    await flush();
    const frames = () => [...container.querySelectorAll<HTMLElement>('[role="dialog"]')];
    expect(frames()).toHaveLength(1);
    await act(async () => useAppStore.setState({ helpOpen: true }));
    expect(frames()).toHaveLength(2);
    expect(frames()[1]!.contains(document.activeElement)).toBe(true);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useAppStore.getState().helpOpen).toBe(false);
    expect(frames()).toHaveLength(1);
    expect(frames()[0]!.textContent).toContain("What's new");
  });

  it('closes with the Close button', async () => {
    answers({ version: '0.2.7' });
    await mount();
    await act(async () => button('Close').click());
    expect(dialog()).toBeNull();
  });

  it('closes with the × button', async () => {
    answers({ version: '0.2.7' });
    await mount();
    await act(async () => crossButton().click());
    expect(dialog()).toBeNull();
  });

  it('closes with Escape, which stops at this dialog', async () => {
    answers({ version: '0.2.7' });
    await mount();
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(dialog()).toBeNull();
    expect(outer).not.toHaveBeenCalled();
    document.removeEventListener('keydown', outer);
  });

  it('opens Star in the external browser', async () => {
    answers({ version: '0.2.7' });
    await mount();
    await act(async () => link('Give us a star!').click());
    expect(openExternal).toHaveBeenCalledWith('https://github.com/serpiff/serpiff', false);
    expect(dialog()).not.toBeNull();
  });

  it('opens the full changelog in the external browser', async () => {
    answers({ version: '0.2.7' });
    await mount();
    await act(async () => link('Full changelog').click());
    expect(openExternal).toHaveBeenCalledWith('https://github.com/serpiff/serpiff/blob/main/CHANGELOG.md', false);
  });

  it('opens an http(s) link of the body externally (a reference-style one too) and leaves other links as text', async () => {
    answers({ version: '0.2.7' });
    await mount();
    const body = container.querySelector('#whats-new-dialog-body')!;
    expect([...body.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['https://serpiff.com/', 'https://serpiff.com/ref']);
    expect(body.textContent).toContain('mail');
    await act(async () => (body.querySelector('a') as HTMLElement).click());
    expect(openExternal).toHaveBeenCalledWith('https://serpiff.com/', false);
  });

  it('focuses Close and keeps Tab inside', async () => {
    answers({ version: '0.2.7' });
    await mount();
    expect(document.activeElement).toBe(button('Close'));
    // Close is the last: Tab wraps to the first (Star); Shift+Tab from it goes back to Close.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(link('Give us a star!'));
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(button('Close'));
  });

  it('moves Tab and Shift+Tab to the next / previous element from the middle, and wraps at the ends', async () => {
    answers({ version: '0.2.7' });
    await mount();
    const tab = async (shiftKey = false) => {
      const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true });
      await act(async () => {
        document.dispatchEvent(e);
      });
      expect(e.defaultPrevented).toBe(true);
    };
    const body = container.querySelector<HTMLElement>('#whats-new-dialog-body')!;
    const bodyLinks = [...body.querySelectorAll<HTMLElement>('a')];
    const order = [link('Give us a star!'), crossButton(), body, ...bodyLinks, link('Full changelog'), button('Close')];
    // Forward from Star through the whole list, then wrapping to Star.
    link('Give us a star!').focus();
    for (const next of [...order.slice(1), order[0]!]) {
      await tab();
      expect(document.activeElement).toBe(next);
    }
    // Backward from Star wraps to Close, then back through the list.
    for (const prev of [...order].reverse()) {
      await tab(true);
      expect(document.activeElement).toBe(prev);
    }
  });

  it('sends Tab from outside the dialog to the first element and Shift+Tab to the last', async () => {
    answers({ version: '0.2.7' });
    await mount();
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(link('Give us a star!'));
    (document.activeElement as HTMLElement).blur();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(button('Close'));
  });

  it('takes focus only once the loading overlay is gone, and returns it afterwards', async () => {
    const before = document.createElement('button');
    document.body.appendChild(before);
    before.focus();
    setInputBlocked(true);
    answers({ version: '0.2.7' });
    await mount();
    expect(document.activeElement).not.toBe(button('Close'));
    await act(async () => setInputBlocked(false));
    expect(document.activeElement).toBe(button('Close'));
    await act(async () => button('Close').click());
    expect(document.activeElement).toBe(before);
    before.remove();
  });
});

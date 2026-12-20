// @vitest-environment happy-dom
//
// The consent gate (docs/design.md §22 「使用許諾契約書とプライバシーポリシーへの同意」 「止め方」
// 「同意画面（2 段階目）」): only the consent screen while consent is required, the boxes and the
// button, a stale version, going back on `consent_required`, and declining.

import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../api/client';
import type { ConsentStatus } from '../../api/consent';
import { legalVersion } from '../../lib/legal';
import { isInputBlocked } from '../../lib/inputBlock';
import { useAppStore } from '../../store';
import { keys } from '../../api/queries';
import { LANGUAGE_UPDATED_EVENT, LanguageBridge } from '../../i18n/LanguageBridge';
import { ConsentGate } from './ConsentGate';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
  apiDelete: (path: string) => apiDelete(path),
}));

const isApp = vi.fn<() => boolean>();
const quitApp = vi.fn<() => Promise<boolean>>();
const focusSelf = vi.fn<() => void>();
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  isApp: () => isApp(),
  quitApp: () => quitApp(),
  focusSelf: () => focusSelf(),
}));

// The app's answer about this window's place (§89); resolved at once unless a test holds it.
const roleReady = vi.fn<() => Promise<void>>(() => Promise.resolve());
vi.mock('../../lib/windowRole', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/windowRole')>()),
  windowRoleReady: () => roleReady(),
}));

const openExternal = vi.fn<(href: string, isApp: boolean) => void>();
vi.mock('../../lib/externalLink', () => ({
  openExternal: (href: string, app: boolean) => openExternal(href, app),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EULA = legalVersion('eula');
const PRIVACY = legalVersion('privacy');
const FIRST: ConsentStatus = { required: true, eula_version: EULA, privacy_version: PRIVACY, accepted: null };
const DONE: ConsentStatus = {
  required: false,
  eula_version: EULA,
  privacy_version: PRIVACY,
  accepted: { eula_version: EULA, privacy_version: PRIVACY, accepted_at: '2026-10-07T00:00:00Z' },
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;
let served: ConsentStatus;
let childFetches: number;
let childFails: boolean;

/** Stands for the app: one query of its own. */
function Child() {
  useQuery({
    queryKey: ['repos'],
    queryFn: async () => {
      childFetches += 1;
      if (childFails) throw new ApiError(403, 'agree first', undefined, undefined, undefined, undefined, 'consent_required');
      return [];
    },
    retry: false,
  });
  return createElement('div', { id: 'app' }, 'the app');
}

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;
const boxes = () => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
const click = (el: Element) =>
  act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });

async function mount() {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(ConsentGate, null, createElement(Child))));
  });
  await settle();
}

beforeEach(() => {
  // The texts below are Japanese: the tests that compare them run in Japanese (the store's initial language is `en`).
  useAppStore.setState({ language: 'ja' });
  served = FIRST;
  childFetches = 0;
  childFails = false;
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/consent') return served;
    // These tests are about the stand-alone consent screen: the first-run guide is over.
    if (path === '/api/onboarding') return { required: false, step: 'welcome' };
    throw new Error(`unexpected GET ${path}`);
  });
  apiPost.mockReset();
  apiDelete.mockReset();
  isApp.mockReset();
  isApp.mockReturnValue(false);
  roleReady.mockReset().mockImplementation(() => Promise.resolve());
  localStorage.clear();
  useAppStore.setState({ fixedMode: null });
  quitApp.mockReset();
  focusSelf.mockReset();
  openExternal.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  useAppStore.setState({ language: 'en' });
  act(() => useAppStore.getState().setUpdaterState(null));
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('ConsentGate', () => {
  it('draws only the consent screen while consent is required, and starts no other fetch', async () => {
    await mount();
    expect(container.querySelector('#app')).toBeNull();
    expect(container.querySelector('h1')!.textContent).toBe('serpiffを使う前に');
    expect(childFetches).toBe(0);
    expect(apiGet.mock.calls.map((c) => c[0]).sort()).toEqual(['/api/consent', '/api/onboarding']);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('covers the consent screen while the app updates itself (§17)', async () => {
    await mount();
    const overlays = () => document.querySelectorAll('[data-loading-overlay]');
    expect(overlays()).toHaveLength(0);
    act(() => useAppStore.getState().setUpdaterState({ phase: 'downloading', percent: 5 }));
    expect(overlays()).toHaveLength(1);
    expect(overlays()[0].textContent).toBe('アップデートをダウンロードしています…（5%）');
    expect(container.hasAttribute('inert')).toBe(true);
    expect(isInputBlocked()).toBe(true);
    act(() => useAppStore.getState().setUpdaterState(null));
    expect(overlays()).toHaveLength(0);
    expect(container.hasAttribute('inert')).toBe(false);
    expect(isInputBlocked()).toBe(false);
  });

  it('covers the loading and load-failure branches too (§17)', async () => {
    apiGet.mockReset().mockImplementation(() => new Promise(() => {}));
    await mount();
    expect(container.textContent).toBe('');
    act(() => useAppStore.getState().setUpdaterState({ phase: 'installing' }));
    expect(document.querySelector('[data-loading-overlay]')?.textContent).toBe('アップデートをインストールしています…');
    act(() => useAppStore.getState().setUpdaterState(null));
    act(() => root.unmount());
    root = createRoot(container);
    apiGet.mockReset().mockRejectedValue(new ApiError(500, 'boom'));
    await mount();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    act(() => useAppStore.getState().setUpdaterState({ phase: 'relaunching' }));
    expect(document.querySelector('[data-loading-overlay]')?.textContent).toBe('再起動しています…');
  });

  it('draws the app when consent is already given', async () => {
    served = DONE;
    await mount();
    expect(container.querySelector('#app')).not.toBeNull();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('shows the load error and retries when GET /api/consent fails', async () => {
    apiGet.mockRejectedValueOnce(new ApiError(500, 'boom'));
    await mount();
    expect(container.textContent).toContain('serpiffを読み込めませんでした（boom）');
    expect(container.querySelector('#app')).toBeNull();
    await click(button('再試行'));
    await settle();
    expect(container.querySelector('h1')!.textContent).toBe('serpiffを使う前に');
  });

  it('switches the text with the tabs, titled with the versions', async () => {
    await mount();
    const tabs = [...container.querySelectorAll('[role="tab"]')];
    expect(tabs.map((t) => t.textContent)).toEqual([`使用許諾契約書（第${EULA}版）`, `プライバシーポリシー（第${PRIVACY}版）`]);
    expect(container.querySelector('[role="tabpanel"] h1')!.textContent).toContain('使用許諾契約書');
    await click(tabs[1]!);
    expect(container.querySelector('[role="tabpanel"] h1')!.textContent).toContain('プライバシーポリシー');
  });

  it('enables 同意して始める only with both boxes on, then posts the shown versions', async () => {
    await mount();
    const accept = button('同意して始める');
    expect(accept.disabled).toBe(true);
    await click(boxes()[0]!);
    expect(accept.disabled).toBe(true);
    await click(boxes()[1]!);
    expect(accept.disabled).toBe(false);
    await click(boxes()[0]!);
    expect(accept.disabled).toBe(true);
    await click(boxes()[0]!);

    apiPost.mockResolvedValue(DONE);
    await click(accept);
    await settle();
    expect(apiPost).toHaveBeenCalledWith('/api/consent', { eula_version: EULA, privacy_version: PRIVACY });
    expect(container.querySelector('#app')).not.toBeNull();
  });

  // docs/design.md §44: `GET /api/language` is outside the gate, so the bridge above the gate takes the
  // language before the agreement, and the gate keeps its query when it drops the others.
  it('takes the server language before consent, and keeps its query when the gate drops the others', async () => {
    useAppStore.setState({ language: 'en' });
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/consent') return served;
      if (path === '/api/onboarding') return { required: false, step: 'welcome' };
      if (path === '/api/language') return { language: 'ja' };
      throw new Error(`unexpected GET ${path}`);
    });
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(LanguageBridge),
          createElement(ConsentGate, null, createElement(Child)),
        ),
      );
    });
    await settle();
    await settle();
    expect(apiGet.mock.calls.map((c) => c[0])).not.toContain('/api/settings');
    expect(useAppStore.getState().language).toBe('ja');
    expect(container.querySelector('h1')!.textContent).toBe('serpiffを使う前に');
    expect(qc.getQueryData(keys.language())).toEqual({ language: 'ja' });
    // The screen follows a language change announced by the app.
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/consent') return served;
      if (path === '/api/onboarding') return { required: false, step: 'welcome' };
      if (path === '/api/language') return { language: 'en' };
      throw new Error(`unexpected GET ${path}`);
    });
    act(() => void window.dispatchEvent(new Event(LANGUAGE_UPDATED_EVENT)));
    await settle();
    await settle();
    expect(container.querySelector('h1')!.textContent).toBe('Before you use serpiff');
  });

  it('says in English only that the documents are Japanese only, keeping their names and the changed lines in Japanese', async () => {
    useAppStore.setState({ language: 'en' });
    served = {
      required: true,
      eula_version: EULA,
      privacy_version: PRIVACY,
      accepted: { eula_version: EULA - 1, privacy_version: PRIVACY, accepted_at: '2026-10-07T00:00:00Z' },
    };
    await mount();
    const note = 'The License Agreement (使用許諾契約書) and the Privacy Policy (プライバシーポリシー) are available in Japanese only.';
    expect(container.querySelector('h1')!.textContent).toBe('Before you use serpiff');
    expect(container.textContent).toContain(note);
    // The note comes after the changed lines and before the tabs.
    const noteEl = [...container.querySelectorAll('p')].find((p) => p.textContent === note)!;
    const changedEl = container.querySelector('[class*="changed"]')!;
    const tablist = container.querySelector('[role="tablist"]')!;
    expect(changedEl.compareDocumentPosition(noteEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(noteEl.compareDocumentPosition(tablist) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...container.querySelectorAll('[role="tab"]')].map((t) => t.textContent)).toEqual([
      `使用許諾契約書（第${EULA}版）`,
      `プライバシーポリシー（第${PRIVACY}版）`,
    ]);
    expect(container.querySelector('[class*="changed"]')!.textContent).toBe(`使用許諾契約書が第${EULA - 1}版から第${EULA}版に変わりました`);
    // The Japanese parts say so with `lang="ja"` even here; the English note, with its Japanese names, does not.
    expect([...container.querySelectorAll('[role="tab"]')].map((t) => t.getAttribute('lang'))).toEqual(['ja', 'ja']);
    expect(container.querySelector('[role="tabpanel"]')!.getAttribute('lang')).toBe('ja');
    expect(changedEl.getAttribute('lang')).toBe('ja');
    expect(noteEl.hasAttribute('lang')).toBe(false);
    expect(button('Agree and Start').disabled).toBe(true);
    expect(button('Decline')).toBeDefined();
    expect(container.textContent).toContain('I have read and agree to the License Agreement and the Privacy Policy.');
    // Japanese: no note.
    act(() => useAppStore.getState().setLanguage('ja'));
    expect(container.textContent).not.toContain('available in Japanese only');
  });

  it('says which document changed since the last agreement', async () => {
    // The bundled texts are the current ones; the last agreement was to older versions.
    served = {
      required: true,
      eula_version: EULA,
      privacy_version: PRIVACY,
      accepted: { eula_version: EULA - 1, privacy_version: PRIVACY - 1, accepted_at: '2026-10-07T00:00:00Z' },
    };
    await mount();
    const text = container.textContent!;
    expect(text).toContain(`使用許諾契約書が第${EULA - 1}版から第${EULA}版に変わりました`);
    expect(text).toContain(`プライバシーポリシーが第${PRIVACY - 1}版から第${PRIVACY}版に変わりました`);
  });

  it('names only the document that changed, and nothing on a first run', async () => {
    await mount();
    expect(container.querySelector('[class*="changed"]')).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    served = {
      required: true,
      eula_version: EULA,
      privacy_version: PRIVACY,
      accepted: { eula_version: EULA, privacy_version: PRIVACY - 1, accepted_at: '2026-10-07T00:00:00Z' },
    };
    await mount();
    const items = [...container.querySelectorAll('[class*="changed"] li')].map((li) => li.textContent);
    expect(items).toEqual([`プライバシーポリシーが第${PRIVACY - 1}版から第${PRIVACY}版に変わりました`]);
  });

  it('reads the state again on a 409 with the same versions and lets the next press through', async () => {
    // The server changed for a moment (no version mismatch with the bundled texts).
    await mount();
    await click(boxes()[0]!);
    await click(boxes()[1]!);
    apiPost.mockRejectedValueOnce(new ApiError(409, 'changed', undefined, undefined, undefined, undefined, 'stale_version'));
    await click(button('同意して始める'));
    await settle();
    expect(apiGet.mock.calls.filter((c) => c[0] === '/api/consent')).toHaveLength(2);
    expect(container.textContent).toContain('文書が更新されました');
    expect(container.textContent).not.toContain('再読み込み');
    expect(boxes().every((b) => !b.checked)).toBe(true);
    await click(boxes()[0]!);
    await click(boxes()[1]!);
    apiPost.mockResolvedValue(DONE);
    await click(button('同意して始める'));
    await settle();
    expect(container.querySelector('#app')).not.toBeNull();
  });

  it('asks for a reload, never loops, when the server versions differ from the bundled texts', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    await mount();
    await click(boxes()[0]!);
    await click(boxes()[1]!);
    apiPost.mockRejectedValue(new ApiError(409, 'changed', undefined, undefined, undefined, undefined, 'stale_version'));
    served = {
      required: true,
      eula_version: EULA + 1,
      privacy_version: PRIVACY,
      accepted: { eula_version: EULA, privacy_version: PRIVACY, accepted_at: '2026-10-07T00:00:00Z' },
    };
    await click(button('同意して始める'));
    await settle();
    expect(container.textContent).toContain('serpiffが更新されました。ページを再読み込みしてください');
    expect(button('同意して始める').disabled).toBe(true);
    expect(container.querySelector('#app')).toBeNull();
    // Nothing reloads by itself; the button does it once.
    expect(reload).not.toHaveBeenCalled();
    await click(button('再読み込み'));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('asks for a reload at once when the first read already differs', async () => {
    served = { required: true, eula_version: EULA, privacy_version: PRIVACY + 1, accepted: null };
    await mount();
    expect(container.textContent).toContain('ページを再読み込みしてください');
    expect(button('同意して始める').disabled).toBe(true);
  });

  it('shows another failure of the POST and keeps the boxes', async () => {
    await mount();
    await click(boxes()[0]!);
    await click(boxes()[1]!);
    apiPost.mockRejectedValue(new ApiError(500, 'disk full'));
    await click(button('同意して始める'));
    await settle();
    expect(container.textContent).toContain('同意の記録に失敗しました（disk full）');
    expect(boxes().every((b) => b.checked)).toBe(true);
  });

  it('goes back to the screen when a request answers consent_required, and stops the other queries', async () => {
    served = DONE;
    await mount();
    expect(childFetches).toBe(1);
    served = FIRST;
    childFails = true;
    await act(async () => {
      await qc.refetchQueries({ queryKey: ['repos'] });
    });
    await settle();
    expect(container.querySelector('#app')).toBeNull();
    expect(container.querySelector('h1')!.textContent).toBe('serpiffを使う前に');
    expect(qc.getQueryCache().find({ queryKey: ['repos'] })).toBeUndefined();
    const fetched = childFetches;
    await settle();
    expect(childFetches).toBe(fetched);
  });

  it('ignores Escape and a backdrop click', async () => {
    await mount();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await click(container.querySelector('[role="dialog"]')!);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('declining in a browser says serpiff cannot be used', async () => {
    await mount();
    await click(button('同意しない'));
    expect(container.textContent).toContain('同意するまでserpiffは使えません');
    expect(quitApp).not.toHaveBeenCalled();
  });

  it('withdraws nothing when declining the stand-alone screen, in a browser or in the app', async () => {
    await mount();
    await click(button('同意しない'));
    expect(apiDelete).not.toHaveBeenCalled();
    act(() => root.unmount());
    root = createRoot(container);
    isApp.mockReturnValue(true);
    quitApp.mockResolvedValue(true);
    await mount();
    await click(button('同意しない'));
    await click(button('終了する'));
    await settle();
    expect(quitApp).toHaveBeenCalledTimes(1);
    expect(apiDelete).not.toHaveBeenCalled();
  });

  it('declining clears both boxes', async () => {
    await mount();
    await click(boxes()[0]!);
    await click(boxes()[1]!);
    await click(button('同意しない'));
    expect(boxes().map((b) => b.checked)).toEqual([false, false]);
  });

  const pressKey = (key: string, shiftKey = false) =>
    act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
    });
  const quitDialog = () => container.querySelector('[role="alertdialog"]');
  const pressEsc = () =>
    act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });

  it('declining in the app asks first and does not quit yet', async () => {
    isApp.mockReturnValue(true);
    await mount();
    await click(button('同意しない'));
    const dialog = quitDialog()!;
    expect(dialog.textContent).toContain('serpiffを終了しますか？');
    expect(dialog.textContent).toContain('使用許諾契約書とプライバシーポリシーに同意しないと、serpiffは使えません。');
    expect(document.activeElement).toBe(button('キャンセル'));
    expect(quitApp).not.toHaveBeenCalled();
  });

  it('closes the question with キャンセル, giving the focus back to 同意しない, without quitting', async () => {
    isApp.mockReturnValue(true);
    await mount();
    await click(button('同意しない'));
    await click(button('キャンセル'));
    expect(quitDialog()).toBeNull();
    expect(document.activeElement).toBe(button('同意しない'));
    expect(quitApp).not.toHaveBeenCalled();
  });

  it('closes the question when the backdrop is clicked, not when the dialog is', async () => {
    isApp.mockReturnValue(true);
    await mount();
    await click(button('同意しない'));
    await click(quitDialog()!);
    expect(quitDialog()).not.toBeNull();
    // A press that started inside and ended on the backdrop does not close (§48); one on the backdrop does.
    await act(async () => {
      quitDialog()!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      quitDialog()!.parentElement!.click();
    });
    expect(quitDialog()).not.toBeNull();
    await act(async () => {
      quitDialog()!.parentElement!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      quitDialog()!.parentElement!.click();
    });
    expect(quitDialog()).toBeNull();
    expect(document.activeElement).toBe(button('同意しない'));
    expect(quitApp).not.toHaveBeenCalled();
  });

  it('keeps Tab inside the question, entering it from outside', async () => {
    isApp.mockReturnValue(true);
    await mount();
    await click(button('同意しない'));
    expect(document.activeElement).toBe(button('キャンセル'));
    const x = quitDialog()!.querySelector<HTMLButtonElement>('button[aria-label="閉じる"]')!;
    await pressKey('Tab');
    expect(document.activeElement).toBe(button('終了する'));
    await pressKey('Tab');
    expect(document.activeElement).toBe(x);
    await pressKey('Tab');
    expect(document.activeElement).toBe(button('キャンセル'));
    await pressKey('Tab', true);
    expect(document.activeElement).toBe(x);
    await pressKey('Tab', true);
    expect(document.activeElement).toBe(button('終了する'));
    button('同意して始める').focus();
    await pressKey('Tab');
    expect(document.activeElement).toBe(x);
    button('同意して始める').focus();
    await pressKey('Tab', true);
    expect(document.activeElement).toBe(button('終了する'));
  });

  it('has a ✕ that cancels like キャンセル, and is disabled while quitting', async () => {
    isApp.mockReturnValue(true);
    let finish: (done: boolean) => void = () => {};
    quitApp.mockReturnValue(new Promise<boolean>((r) => (finish = r)));
    await mount();
    await click(button('同意しない'));
    const x = quitDialog()!.querySelector<HTMLButtonElement>('button[aria-label="閉じる"]')!;
    expect(x.disabled).toBe(false);
    await click(x);
    expect(quitDialog()).toBeNull();
    expect(quitApp).not.toHaveBeenCalled();
    await click(button('同意しない'));
    await click(button('終了する'));
    expect(quitDialog()!.querySelector<HTMLButtonElement>('button[aria-label="閉じる"]')!.disabled).toBe(true);
    await act(async () => finish(false));
  });

  it('keeps the question open and disabled while quitting, then closes it', async () => {
    isApp.mockReturnValue(true);
    let finish: (done: boolean) => void = () => {};
    quitApp.mockReturnValue(new Promise<boolean>((r) => (finish = r)));
    await mount();
    await click(button('同意しない'));
    await click(button('終了する'));
    expect(quitDialog()).not.toBeNull();
    expect(button('終了する').disabled).toBe(true);
    expect(button('キャンセル').disabled).toBe(true);
    await pressEsc();
    await click(quitDialog()!.parentElement!);
    expect(quitDialog()).not.toBeNull();
    await act(async () => finish(false));
    expect(quitDialog()).toBeNull();
    expect(container.textContent).toContain('同意するまでserpiffは使えません');
    expect(quitApp).toHaveBeenCalledTimes(1);
  });

  it('cannot decline while the agreement is being recorded', async () => {
    await mount();
    await click(boxes()[0]!);
    await click(boxes()[1]!);
    let finish: (s: ConsentStatus) => void = () => {};
    apiPost.mockReturnValue(new Promise<ConsentStatus>((r) => (finish = r)));
    await click(button('同意して始める'));
    await settle();
    expect(button('同意しない').disabled).toBe(true);
    await act(async () => finish(DONE));
    await settle();
    expect(container.querySelector('#app')).not.toBeNull();
  });

  it('drops the question when the agreement is recorded under it', async () => {
    isApp.mockReturnValue(true);
    await mount();
    await click(button('同意しない'));
    expect(quitDialog()).not.toBeNull();
    await click(boxes()[0]!);
    await click(boxes()[1]!);
    let finish: (s: ConsentStatus) => void = () => {};
    apiPost.mockReturnValue(new Promise<ConsentStatus>((r) => (finish = r)));
    await click(button('同意して始める'));
    await settle();
    expect(quitDialog()).not.toBeNull();
    await act(async () => finish(DONE));
    await settle();
    expect(quitDialog()).toBeNull();
  });

  it('drops the question when the app is drawn instead', async () => {
    isApp.mockReturnValue(true);
    await mount();
    await click(button('同意しない'));
    expect(quitDialog()).not.toBeNull();
    served = DONE;
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['consent'] });
    });
    await settle();
    expect(container.querySelector('#app')).not.toBeNull();
    expect(quitDialog()).toBeNull();
  });

  it('closes the question with Esc like キャンセル', async () => {
    isApp.mockReturnValue(true);
    await mount();
    await click(button('同意しない'));
    await pressEsc();
    expect(quitDialog()).toBeNull();
    expect(document.activeElement).toBe(button('同意しない'));
    expect(quitApp).not.toHaveBeenCalled();
  });

  it('quits the app with 終了する', async () => {
    isApp.mockReturnValue(true);
    quitApp.mockResolvedValue(true);
    await mount();
    await click(button('同意しない'));
    await click(button('終了する'));
    await settle();
    expect(quitApp).toHaveBeenCalledTimes(1);
    // The app is going away: the question stays, disabled, rather than flashing the screen back.
    expect(quitDialog()).not.toBeNull();
    expect(button('終了する').disabled).toBe(true);
    expect(container.textContent).not.toContain('同意するまで');
  });

  it('says so after 終了する when quitting failed', async () => {
    isApp.mockReturnValue(true);
    quitApp.mockResolvedValue(false);
    await mount();
    await click(button('同意しない'));
    await click(button('終了する'));
    await settle();
    expect(container.textContent).toContain('同意するまでserpiffは使えません');
  });

  it('asks nothing in a browser', async () => {
    await mount();
    await click(button('同意しない'));
    expect(quitDialog()).toBeNull();
  });

  it('opens a middle-clicked link outside this window too', async () => {
    await mount();
    const link = container.querySelector<HTMLAnchorElement>('[role="tabpanel"] a[href^="https://"]')!;
    const event = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 });
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(openExternal).toHaveBeenCalledWith(link.href, false);
  });

  it('draws no link for anything but http(s)', async () => {
    await mount();
    const hrefs = [...container.querySelectorAll('[role="tabpanel"] a')].map((a) => a.getAttribute('href'));
    expect(hrefs.length).toBeGreaterThan(0);
    expect(hrefs.every((h) => /^https?:/.test(h ?? ''))).toBe(true);
  });

  it('wires the tabs to the panel and moves between them with the arrow keys', async () => {
    await mount();
    const tabs = () => [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
    const panel = container.querySelector('[role="tabpanel"]')!;
    expect(tabs()[0]!.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.getAttribute('aria-labelledby')).toBe(tabs()[0]!.id);
    tabs()[0]!.focus();
    await act(async () => {
      tabs()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(tabs()[1]!.getAttribute('aria-selected')).toBe('true');
    expect(panel.getAttribute('aria-labelledby')).toBe(tabs()[1]!.id);
    expect(document.activeElement).toBe(tabs()[1]);
    await act(async () => {
      tabs()[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    });
    expect(tabs()[0]!.getAttribute('aria-selected')).toBe('true');
  });

  it('puts the focus on the heading when it opens', async () => {
    await mount();
    expect(document.activeElement).toBe(container.querySelector('h1'));
  });

  it('opens a link in the text outside this window', async () => {
    await mount();
    const link = container.querySelector<HTMLAnchorElement>('[role="tabpanel"] a[href^="https://"]');
    expect(link).not.toBeNull();
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    link!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(openExternal).toHaveBeenCalledWith(link!.href, false);
  });

  // docs/design.md §89 「1 つのウィンドウにだけ出すもの」
  describe('with two windows in the app', () => {
    const notice = () => container.querySelector('[data-testid="consent-other-window-notice"]');

    it('draws the notice, not the consent screen, in the Develop window', async () => {
      isApp.mockReturnValue(true);
      useAppStore.setState({ fixedMode: 'develop' });
      await mount();
      expect(notice()!.textContent).toContain('Reviewのウィンドウで使用許諾契約書とプライバシーポリシーに同意してください。');
      expect(button('Reviewのウィンドウを表示')).toBeDefined();
      expect(boxes()).toHaveLength(0);
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(container.querySelector('#app')).toBeNull();
    });

    it('says to go through the guide when the first-run guide is not finished', async () => {
      isApp.mockReturnValue(true);
      useAppStore.setState({ fixedMode: 'develop' });
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/consent') return DONE;
        if (path === '/api/onboarding') return { required: true, step: 'setup' };
        throw new Error(`unexpected GET ${path}`);
      });
      await mount();
      expect(notice()!.textContent).toContain('Reviewのウィンドウで初回の案内を進めてください。');
    });

    it('hands setAppMode(review) over with the button', async () => {
      isApp.mockReturnValue(true);
      const setAppMode = vi.fn();
      useAppStore.setState({ fixedMode: 'develop', setAppMode });
      await mount();
      await click(button('Reviewのウィンドウを表示'));
      expect(setAppMode).toHaveBeenCalledWith('review');
      useAppStore.setState({ setAppMode: useAppStore.getInitialState().setAppMode });
    });

    it('draws nothing until the role is known, then the notice', async () => {
      isApp.mockReturnValue(true);
      let release!: () => void;
      roleReady.mockImplementation(() => new Promise<void>((r) => (release = r)));
      await mount();
      expect(container.textContent).toBe('');
      useAppStore.setState({ fixedMode: 'develop' });
      await act(async () => release());
      await settle();
      expect(notice()).not.toBeNull();
    });

    it('draws the consent screen in the Review window and in a browser, and when the fixing ends', async () => {
      isApp.mockReturnValue(true);
      useAppStore.setState({ fixedMode: 'develop' });
      await mount();
      expect(notice()).not.toBeNull();
      act(() => useAppStore.setState({ fixedMode: null }));
      expect(notice()).toBeNull();
      expect(container.querySelector('h1')!.textContent).toBe('serpiffを使う前に');
      act(() => useAppStore.setState({ fixedMode: 'review' }));
      expect(container.querySelector('h1')!.textContent).toBe('serpiffを使う前に');
    });

    it('drops the quit question when the window becomes the Develop one', async () => {
      isApp.mockReturnValue(true);
      await mount();
      await click(button('同意しない'));
      expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
      act(() => useAppStore.setState({ fixedMode: 'develop' }));
      expect(notice()).not.toBeNull();
      act(() => useAppStore.setState({ fixedMode: null }));
      expect(container.querySelector('h1')!.textContent).toBe('serpiffを使う前に');
      expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    });

    it('focuses the button of the notice', async () => {
      isApp.mockReturnValue(true);
      useAppStore.setState({ fixedMode: 'develop' });
      await mount();
      expect(document.activeElement).toBe(button('Reviewのウィンドウを表示'));
    });

    it('goes on from the Develop notice to the app when the other window finished the guide', async () => {
      isApp.mockReturnValue(true);
      useAppStore.setState({ fixedMode: 'develop' });
      let guide = true;
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/consent') return DONE;
        if (path === '/api/onboarding') return { required: guide, step: 'setup' };
        throw new Error(`unexpected GET ${path}`);
      });
      await mount();
      expect(notice()).not.toBeNull();
      guide = false;
      await act(async () => void window.dispatchEvent(new StorageEvent('storage', { key: 'serpiff-consent-changed' })));
      await settle();
      expect(notice()).toBeNull();
      expect(container.querySelector('#app')).not.toBeNull();
    });

    it('does not wait for the role when the app is drawn', async () => {
      isApp.mockReturnValue(true);
      roleReady.mockImplementation(() => new Promise<void>(() => {}));
      served = DONE;
      await mount();
      expect(container.querySelector('#app')).not.toBeNull();
    });
  });

  // docs/design.md §17 「ログイン時の起動」 (#1588)
  describe('bringing the window forward when consent is required', () => {
    const guide = (consent: ConsentStatus) =>
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/consent') return consent;
        if (path === '/api/onboarding') return { required: true, step: 'welcome' };
        throw new Error(`unexpected GET ${path}`);
      });

    it('calls focusSelf once for the consent screen in the app, and not again on a redraw', async () => {
      isApp.mockReturnValue(true);
      await mount();
      expect(focusSelf).toHaveBeenCalledTimes(1);
      await click(boxes()[0]!);
      await click(boxes()[1]!);
      expect(focusSelf).toHaveBeenCalledTimes(1);
    });

    it('calls focusSelf once for the guide while consent is required', async () => {
      isApp.mockReturnValue(true);
      guide(FIRST);
      await mount();
      expect(focusSelf).toHaveBeenCalledTimes(1);
    });

    it('does not call it for a guide alone (consent done), or when the app is drawn', async () => {
      isApp.mockReturnValue(true);
      guide(DONE);
      await mount();
      expect(focusSelf).not.toHaveBeenCalled();
      served = DONE;
      apiGet.mockImplementation(async (path) => (path === '/api/consent' ? served : { required: false, step: 'welcome' }));
      await act(async () => void window.dispatchEvent(new StorageEvent('storage', { key: 'serpiff-consent-changed' })));
      await settle();
      expect(focusSelf).not.toHaveBeenCalled();
    });

    it('does not call it outside the app', async () => {
      await mount();
      expect(focusSelf).not.toHaveBeenCalled();
    });

    it('does not call it in the Develop window, which draws the notice', async () => {
      isApp.mockReturnValue(true);
      useAppStore.setState({ fixedMode: 'develop' });
      await mount();
      expect(focusSelf).not.toHaveBeenCalled();
    });

    it('does not call it while the role is unknown, then once it is known', async () => {
      isApp.mockReturnValue(true);
      let release!: () => void;
      roleReady.mockImplementation(() => new Promise<void>((r) => (release = r)));
      await mount();
      expect(focusSelf).not.toHaveBeenCalled();
      await act(async () => release());
      await settle();
      expect(focusSelf).toHaveBeenCalledTimes(1);
    });

    it('does not call it again when consent is withdrawn elsewhere later', async () => {
      isApp.mockReturnValue(true);
      await mount();
      expect(focusSelf).toHaveBeenCalledTimes(1);
      served = DONE;
      await act(async () => void window.dispatchEvent(new StorageEvent('storage', { key: 'serpiff-consent-changed' })));
      await settle();
      served = FIRST;
      await act(async () => void window.dispatchEvent(new StorageEvent('storage', { key: 'serpiff-consent-changed' })));
      await settle();
      expect(focusSelf).toHaveBeenCalledTimes(1);
    });

    it('does not call it when consent is withdrawn after the app was drawn', async () => {
      isApp.mockReturnValue(true);
      served = DONE;
      await mount();
      served = FIRST;
      await act(async () => void window.dispatchEvent(new StorageEvent('storage', { key: 'serpiff-consent-changed' })));
      await settle();
      expect(container.querySelector('h1')!.textContent).toBe('serpiffを使う前に');
      expect(focusSelf).toHaveBeenCalledTimes(1);
    });

    it('calls it once in the Review window of two', async () => {
      isApp.mockReturnValue(true);
      useAppStore.setState({ fixedMode: 'review' });
      await mount();
      expect(focusSelf).toHaveBeenCalledTimes(1);
    });
  });

  // docs/design.md §89 「localStorage の共有」
  describe('keeping windows in step', () => {
    const storage = (key: string) => act(async () => void window.dispatchEvent(new StorageEvent('storage', { key })));

    it('reads consent again on the storage event of another window, and goes back to the screen', async () => {
      served = DONE;
      await mount();
      expect(container.querySelector('#app')).not.toBeNull();
      served = FIRST;
      await storage('serpiff-consent-changed');
      await settle();
      expect(container.querySelector('#app')).toBeNull();
      expect(container.querySelector('h1')!.textContent).toBe('serpiffを使う前に');
    });

    it('goes on to the app when the other window agreed', async () => {
      await mount();
      served = DONE;
      await storage('serpiff-consent-changed');
      await settle();
      expect(container.querySelector('#app')).not.toBeNull();
    });

    it('ignores other keys', async () => {
      await mount();
      const before = apiGet.mock.calls.length;
      await storage('something-else');
      await settle();
      expect(apiGet.mock.calls.length).toBe(before);
    });

    it('writes the key after a withdrawal and after the guide is finished', async () => {
      served = DONE;
      apiGet.mockImplementation(async (path) => {
        if (path === '/api/consent') return served;
        if (path === '/api/onboarding') return { required: true, step: 'setup' };
        throw new Error(`unexpected GET ${path}`);
      });
      apiDelete.mockResolvedValue({ ...FIRST });
      const { withdrawConsent } = await import('../../api/consent');
      await withdrawConsent();
      expect(localStorage.getItem('serpiff-consent-changed')).not.toBeNull();
      localStorage.clear();
      apiPost.mockResolvedValue({ required: false, step: 'setup' });
      const { postOnboarding } = await import('../../api/onboarding');
      await postOnboarding();
      expect(localStorage.getItem('serpiff-consent-changed')).not.toBeNull();
    });

    it('writes the time after a successful agreement, not after a failed one', async () => {
      await mount();
      await click(boxes()[0]!);
      await click(boxes()[1]!);
      apiPost.mockRejectedValueOnce(new ApiError(500, 'boom'));
      await click(button('同意して始める'));
      await settle();
      expect(localStorage.getItem('serpiff-consent-changed')).toBeNull();
      apiPost.mockResolvedValue(DONE);
      await click(button('同意して始める'));
      await settle();
      expect(localStorage.getItem('serpiff-consent-changed')).toMatch(/^\d+-/);
    });
  });
});

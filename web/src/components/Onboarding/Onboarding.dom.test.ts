// @vitest-environment happy-dom
//
// The first-run guide (docs/design.md §22 「初回起動の案内」), through `ConsentGate`, which draws it:
// where a new user, a resumed guide and a version bump start, `戻る` and the skipped ③, the dots,
// ② recorded once, and ⑤ ending the guide.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SETUP_OK, withLanguage } from '../../../.storybook/fixtures';
import { ApiError } from '../../api/client';
import type { ConsentStatus } from '../../api/consent';
import type { OnboardingStatus } from '../../api/onboarding';
import type { SetupInfo } from '../../api/types';
import { legalVersion } from '../../lib/legal';
import { useAppStore } from '../../store';
import { ConsentGate } from '../ConsentGate/ConsentGate';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPost = vi.fn<(path: string, body?: unknown) => Promise<unknown>>();
const apiDelete = vi.fn<(path: string) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPost: (path: string, body?: unknown) => apiPost(path, body),
  apiDelete: (path: string) => apiDelete(path),
}));

const isApp = vi.fn<() => boolean>(() => false);
const quitApp = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
vi.mock('../../lib/tauri', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/tauri')>()),
  isApp: () => isApp(),
  quitApp: () => quitApp(),
}));

// The icon's themed copy is a fetch of its own; the original is enough here.
vi.mock('../../lib/themedSvg', () => ({ useThemedSvgSrc: (src: string) => src }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EULA = legalVersion('eula');
const PRIVACY = legalVersion('privacy');
const FIRST: ConsentStatus = { required: true, eula_version: EULA, privacy_version: PRIVACY, accepted: null };
const AGREED: ConsentStatus = {
  required: false,
  eula_version: EULA,
  privacy_version: PRIVACY,
  accepted: { eula_version: EULA, privacy_version: PRIVACY, accepted_at: '2026-10-10T00:00:00Z' },
};
/** A build before the release asks for no agreement and records none. */
const NO_AGREEMENT: ConsentStatus = { required: false, eula_version: EULA, privacy_version: PRIVACY, accepted: null };
/** git and gh are OK and one language server is not: ④ is shown. */
const LANGUAGES_MISSING = withLanguage(SETUP_OK, 'go', 'missing');
const NOT_READY: SetupInfo = {
  ...LANGUAGES_MISSING,
  ready: false,
  git: { state: 'ok', version: '2.47.0' },
  gh: { state: 'not_logged_in', version: '2.62.0', token_source: 'gh' },
};

let container: HTMLDivElement;
let qc: QueryClient;
let root: Root;
let consent: ConsentStatus;
let onboarding: OnboardingStatus;
let setup: SetupInfo;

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
const clickAndSettle = async (el: Element) => {
  await click(el);
  await settle();
};
// Settles until `done` holds (a query refetched on mount can take a few turns).
const settleUntil = async (done: () => boolean) => {
  for (let i = 0; i < 20 && !done(); i++) await settle();
};
const bubble = () => container.querySelector<HTMLElement>('#onboarding-bubble')!;
const steps = () => container.querySelector('[aria-label^="手順"]')!;
const doneDots = () => [...steps().children].map((d) => d.className.includes('dotDone'));
const deleted = () => apiDelete.mock.calls.filter((c) => c[0] === '/api/consent').length;
const posted = (path: string) => apiPost.mock.calls.filter((c) => c[0] === path).length;
/** `GET /api/lsp/updates` with nothing newer (the Setup rows read it; Issue #1033). */
const NO_LSP_UPDATES = { checked_at: null, checking: false, languages: {} };

const fetched = (path: string) => apiGet.mock.calls.filter((c) => c[0] === path).length;

async function mount() {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(ConsentGate, null, createElement('div', { id: 'app' }, 'the app')),
      ),
    );
  });
  await settle();
}

beforeEach(() => {
  // The texts below are Japanese: the tests that compare them run in Japanese (the store's initial language is `en`).
  useAppStore.setState({ language: 'ja' });
  consent = FIRST;
  onboarding = { required: true, step: 'welcome' };
  setup = LANGUAGES_MISSING;
  isApp.mockReturnValue(false);
  quitApp.mockReset();
  quitApp.mockResolvedValue(true);
  apiGet.mockReset();
  apiGet.mockImplementation(async (path) => {
    if (path === '/api/consent') return consent;
    if (path === '/api/onboarding') return onboarding;
    if (path === '/api/setup') return setup;
    throw new Error(`unexpected GET ${path}`);
  });
  apiPost.mockReset();
  apiDelete.mockReset();
  apiDelete.mockImplementation(async (path) => {
    if (path === '/api/consent') {
      consent = FIRST;
      return consent;
    }
    throw new Error(`unexpected DELETE ${path}`);
  });
  apiPost.mockImplementation(async (path) => {
    if (path === '/api/consent') {
      consent = AGREED;
      return consent;
    }
    if (path === '/api/onboarding') {
      onboarding = { required: false, step: 'setup' };
      return onboarding;
    }
    throw new Error(`unexpected POST ${path}`);
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  useAppStore.setState({ language: 'en' });
  act(() => root.unmount());
  container.remove();
});

describe('Onboarding', () => {
  it('starts a new user at ①, with the app not mounted', async () => {
    await mount();
    expect(container.querySelector('h1')!.textContent).toBe('serpiffへようこそ！');
    expect(container.querySelector('#app')).toBeNull();
    expect(steps().getAttribute('aria-label')).toBe('手順 1 / 5');
    expect(doneDots()).toEqual([true, false, false, false, false]);
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
    // The bubble takes the focus, and Esc or a click on the window closes nothing.
    expect(document.activeElement).toBe(bubble());
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await click(container.querySelector('[role="dialog"]')!);
    expect(container.querySelector('h1')!.textContent).toBe('serpiffへようこそ！');
  });

  it('goes ① → ② → ③ and holds ③ until git and gh are OK', async () => {
    setup = NOT_READY;
    await mount();
    await clickAndSettle(button('はじめる'));
    expect(steps().getAttribute('aria-label')).toBe('手順 2 / 5');
    expect(bubble().textContent).toContain('使用許諾契約書とプライバシーポリシーに同意してください');
    expect(button('同意して次へ').disabled).toBe(true);
    await click(boxes()[0]!);
    await click(boxes()[1]!);
    await clickAndSettle(button('同意して次へ'));
    expect(posted('/api/consent')).toBe(1);

    expect(steps().getAttribute('aria-label')).toBe('手順 3 / 5');
    expect(bubble().textContent).toContain('必須要件のコマンド');
    expect(container.querySelector('li:last-child')!.textContent).toContain('ターミナルでgh auth loginを実行してから、再チェックしてください');
    expect(button('次へ').disabled).toBe(true);
    expect(document.activeElement).toBe(bubble());

    setup = LANGUAGES_MISSING;
    await clickAndSettle(button('再チェック'));
    expect(button('次へ').disabled).toBe(false);
    await clickAndSettle(button('次へ'));
    expect(steps().getAttribute('aria-label')).toBe('手順 4 / 5');
    expect(doneDots()).toEqual([true, true, true, true, false]);
  });

  it('resumes at ④ when git and gh are OK, counts ③ as done, and goes back to ②', async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    await mount();
    expect(bubble().textContent).toContain('言語サーバー');
    expect(steps().getAttribute('aria-label')).toBe('手順 4 / 5');
    // ③ was skipped but is shown as done, like the dots of any other run.
    expect(doneDots()).toEqual([true, true, true, true, false]);

    await clickAndSettle(button('戻る'));
    expect(steps().getAttribute('aria-label')).toBe('手順 2 / 5');
    // The agreement is recorded: both boxes start on.
    expect(boxes().map((b) => b.checked)).toEqual([true, true]);
    expect(button('同意して次へ').disabled).toBe(false);
    await clickAndSettle(button('同意して次へ'));
    // Nothing is recorded again.
    expect(posted('/api/consent')).toBe(0);
    expect(steps().getAttribute('aria-label')).toBe('手順 4 / 5');
  });

  it('resumes at ③ when git or gh is not OK, and ④ goes back past ③ once it became ready', async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    setup = NOT_READY;
    await mount();
    expect(steps().getAttribute('aria-label')).toBe('手順 3 / 5');
    setup = LANGUAGES_MISSING;
    await clickAndSettle(button('再チェック'));
    await clickAndSettle(button('次へ'));
    expect(steps().getAttribute('aria-label')).toBe('手順 4 / 5');
    await clickAndSettle(button('戻る'));
    // ③ is done: not come back to.
    expect(steps().getAttribute('aria-label')).toBe('手順 2 / 5');
  });

  it('goes back to ③ from ④ while git or gh is not OK in the latest check', async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    setup = NOT_READY;
    await mount();
    setup = LANGUAGES_MISSING;
    await clickAndSettle(button('再チェック'));
    await clickAndSettle(button('次へ'));
    // The cache moves back to not ready (a re-check on ④ that finds gh gone).
    setup = NOT_READY;
    await clickAndSettle(button('再チェック'));
    await clickAndSettle(button('戻る'));
    expect(steps().getAttribute('aria-label')).toBe('手順 3 / 5');
  });

  it('skips ④ too when every language server is OK, and ⑤ goes back to ②', async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    setup = SETUP_OK;
    await mount();
    expect(steps().getAttribute('aria-label')).toBe('手順 5 / 5');
    expect(container.querySelector('h1')!.textContent).toBe('準備ができました！');
    expect(doneDots()).toEqual([true, true, true, true, true]);
    await clickAndSettle(button('戻る'));
    expect(steps().getAttribute('aria-label')).toBe('手順 2 / 5');
  });

  it('goes back to ① from ⑤ when ③ and ④ were skipped and no agreement is asked for', async () => {
    consent = NO_AGREEMENT;
    setup = SETUP_OK;
    await mount();
    await clickAndSettle(button('はじめる'));
    expect(steps().getAttribute('aria-label')).toBe('手順 5 / 5');
    await clickAndSettle(button('戻る'));
    expect(container.querySelector('h1')!.textContent).toBe('serpiffへようこそ！');
  });

  it('shows ④ when git and gh are OK and one language server is not', async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    setup = withLanguage(SETUP_OK, 'rust', 'too_old', '1.0.0');
    await mount();
    expect(steps().getAttribute('aria-label')).toBe('手順 4 / 5');
  });

  it('on ③ 次へ, skips ④ when every language server is OK, and ⑤ goes back past ③ to ②', async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    setup = NOT_READY;
    await mount();
    expect(steps().getAttribute('aria-label')).toBe('手順 3 / 5');
    setup = SETUP_OK;
    await clickAndSettle(button('再チェック'));
    await clickAndSettle(button('次へ'));
    expect(steps().getAttribute('aria-label')).toBe('手順 5 / 5');
    await clickAndSettle(button('戻る'));
    expect(steps().getAttribute('aria-label')).toBe('手順 2 / 5');
  });

  it('on ③ 次へ, shows ④ when a language server is not OK, and ⑤ goes back to ④', async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    setup = NOT_READY;
    await mount();
    setup = LANGUAGES_MISSING;
    await clickAndSettle(button('再チェック'));
    await clickAndSettle(button('次へ'));
    expect(steps().getAttribute('aria-label')).toBe('手順 4 / 5');
    await clickAndSettle(button('次へ'));
    await clickAndSettle(button('戻る'));
    expect(steps().getAttribute('aria-label')).toBe('手順 4 / 5');
  });

  it('retries the language servers that are OK on ④’s 再チェック, like the Setup dialog', async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    apiPost.mockImplementation(async (path) => {
      if (path.startsWith('/api/lsp/')) return undefined;
      throw new Error(`unexpected POST ${path}`);
    });
    await mount();
    expect(steps().getAttribute('aria-label')).toBe('手順 4 / 5');
    const setupFetchesBefore = fetched('/api/setup');
    await clickAndSettle(button('再チェック'));
    // `setup` is refetched once (by `useRecheckLanguageServers`), not once more by the screen.
    expect(fetched('/api/setup')).toBe(setupFetchesBefore + 1);
    expect(posted('/api/lsp/typescript/retry')).toBe(1);
    // `go` is missing: only the ones that are OK are retried.
    expect(posted('/api/lsp/go/retry')).toBe(0);
  });

  it('keeps the cached onboarding in step with the first agreement (step: setup)', async () => {
    await mount();
    await clickAndSettle(button('はじめる'));
    await clickAndSettle(boxes()[0]!);
    await clickAndSettle(boxes()[1]!);
    await clickAndSettle(button('同意して次へ'));
    expect(qc.getQueryData(['onboarding'])).toEqual({ required: true, step: 'setup' });
  });

  it('draws the languages in two columns with a way on for every state', async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    await mount();
    const columns = container.querySelectorAll('ul');
    expect(columns).toHaveLength(2);
    // Alphabetical, the first half on the left.
    const names = [...columns].map((c) => [...c.querySelectorAll('li')].map((li) => li.firstElementChild!.firstElementChild!.firstElementChild!.textContent));
    expect(names).toEqual([
      ['C#', 'Go', 'Java', 'Kotlin'],
      ['Python', 'Rust', 'Swift', 'TypeScript'],
    ]);
    // `次へ` is always there, however many are missing (not installing one is skipping it).
    expect(button('次へ').disabled).toBe(false);
  });

  it('asks for the agreement alone, without the guide, when only the versions moved up', async () => {
    consent = { ...FIRST, accepted: { eula_version: EULA - 1, privacy_version: PRIVACY, accepted_at: '2026-10-07T00:00:00Z' } };
    onboarding = { required: false, step: 'setup' };
    await mount();
    expect(container.querySelector('h1')!.textContent).toBe('serpiffを使う前に');
    expect(container.querySelector('[aria-label^="手順"]')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(button('同意して始める')).toBeDefined();
    expect(container.querySelector('#app')).toBeNull();
  });

  it('leaves ② out when no agreement is asked for', async () => {
    consent = NO_AGREEMENT;
    setup = NOT_READY;
    await mount();
    await clickAndSettle(button('はじめる'));
    expect(steps().getAttribute('aria-label')).toBe('手順 3 / 5');
    await clickAndSettle(button('戻る'));
    // Back past the missing ② to ①.
    expect(container.querySelector('h1')!.textContent).toBe('serpiffへようこそ！');
    expect(posted('/api/consent')).toBe(0);
  });

  it('puts ② back when a later request says the agreement is missing', async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    await mount();
    expect(steps().getAttribute('aria-label')).toBe('手順 4 / 5');
    consent = FIRST;
    await act(async () => {
      await qc
        .fetchQuery({
          queryKey: ['elsewhere'],
          queryFn: async () => {
            throw new ApiError(403, 'agree first', undefined, undefined, undefined, undefined, 'consent_required');
          },
        })
        .catch(() => undefined);
    });
    await settle();
    expect(steps().getAttribute('aria-label')).toBe('手順 2 / 5');
    expect(boxes().map((b) => b.checked)).toEqual([false, false]);
    // Agreeing again goes on from ③/④ again.
    await click(boxes()[0]!);
    await click(boxes()[1]!);
    await clickAndSettle(button('同意して次へ'));
    expect(posted('/api/consent')).toBe(1);
    expect(steps().getAttribute('aria-label')).toBe('手順 4 / 5');
  });

  it('rains the confetti on ⑤ each time it opens, and ⑤ はじめる ends the guide', async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    await mount();
    await clickAndSettle(button('次へ'));
    expect(steps().getAttribute('aria-label')).toBe('手順 5 / 5');
    expect(doneDots()).toEqual([true, true, true, true, true]);
    expect(container.querySelector('h1')!.textContent).toBe('準備ができました！');
    const first = container.querySelector('[data-testid="confetti"]')!;
    expect(first.getAttribute('aria-hidden')).toBe('true');
    expect(first.children).toHaveLength(32);

    await clickAndSettle(button('戻る'));
    expect(steps().getAttribute('aria-label')).toBe('手順 4 / 5');
    expect(container.querySelector('[data-testid="confetti"]')).toBeNull();
    await clickAndSettle(button('次へ'));
    const second = container.querySelector('[data-testid="confetti"]')!;
    expect(second).not.toBe(first);

    await clickAndSettle(button('はじめる'));
    expect(posted('/api/onboarding')).toBe(1);
    expect(container.querySelector('#app')).not.toBeNull();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('stays on ⑤ and says so when recording the end fails', async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    await mount();
    await clickAndSettle(button('次へ'));
    apiPost.mockRejectedValueOnce(new Error('disk full'));
    await clickAndSettle(button('はじめる'));
    expect(container.querySelector('#app')).toBeNull();
    expect(container.querySelector('[role="alert"]')!.textContent).toContain('記録に失敗しました');
  });

  it('draws ①, ② and the dots in English, with the note that the documents are Japanese only and their names left in Japanese', async () => {
    useAppStore.setState({ language: 'en' });
    await mount();
    expect(container.querySelector('h1')!.textContent).toBe('Welcome to serpiff!');
    expect(container.querySelector('[role="img"][aria-label^="Step"]')!.getAttribute('aria-label')).toBe('Step 1 of 5');
    await clickAndSettle(button('Get Started'));
    expect(bubble().textContent).toBe('First, please agree to the License Agreement and the Privacy Policy.');
    expect(container.textContent).toContain(
      'The License Agreement (使用許諾契約書) and the Privacy Policy (プライバシーポリシー) are available in Japanese only.',
    );
    // The note comes before the tabs (there are no changed lines on a first run).
    const noteEl = [...container.querySelectorAll('p')].find((p) => p.textContent?.startsWith('The License Agreement ('))!;
    expect(noteEl.compareDocumentPosition(container.querySelector('[role="tablist"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...container.querySelectorAll('[role="tab"]')].map((t) => t.textContent)).toEqual([
      `使用許諾契約書（第${EULA}版）`,
      `プライバシーポリシー（第${PRIVACY}版）`,
    ]);
    expect(button('Back')).toBeDefined();
    expect(button('Decline')).toBeDefined();
    expect(button('Agree and Continue').disabled).toBe(true);
    act(() => useAppStore.getState().setLanguage('ja'));
    expect(container.textContent).not.toContain('available in Japanese only');
    expect(button('同意して次へ')).toBeDefined();
  });

  const toConsent = async () => {
    await mount();
    await clickAndSettle(button('はじめる'));
  };
  const tickBoth = async () => {
    await click(boxes()[0]!);
    await click(boxes()[1]!);
  };
  const stale = () => new ApiError(409, 'changed', undefined, undefined, undefined, undefined, 'stale_version');

  it('reads the state again on a 409 in ②, clears the boxes and says the documents changed', async () => {
    await toConsent();
    await tickBoth();
    apiPost.mockRejectedValueOnce(stale());
    await clickAndSettle(button('同意して次へ'));
    expect(apiGet.mock.calls.filter((c) => c[0] === '/api/consent').length).toBe(2);
    expect(container.textContent).toContain('文書が更新されました');
    expect(steps().getAttribute('aria-label')).toBe('手順 2 / 5');
    expect(boxes().every((b) => !b.checked)).toBe(true);
    await tickBoth();
    await clickAndSettle(button('同意して次へ'));
    expect(steps().getAttribute('aria-label')).toBe('手順 4 / 5');
  });

  it('asks for a reload, and cannot go on, when the server versions differ from the bundled texts', async () => {
    consent = { ...FIRST, eula_version: EULA + 1 };
    await toConsent();
    expect(container.textContent).toContain('serpiffが更新されました。ページを再読み込みしてください');
    expect(button('再読み込み')).toBeDefined();
    await tickBoth();
    expect(button('同意して次へ').disabled).toBe(true);
    await clickAndSettle(button('同意して次へ'));
    expect(posted('/api/consent')).toBe(0);
  });

  it('keeps ② and the boxes, and says so, when recording the agreement fails', async () => {
    await toConsent();
    await tickBoth();
    apiPost.mockRejectedValueOnce(new ApiError(500, 'disk full'));
    await clickAndSettle(button('同意して次へ'));
    expect(container.textContent).toContain('同意の記録に失敗しました（disk full）');
    expect(steps().getAttribute('aria-label')).toBe('手順 2 / 5');
    expect(boxes().every((b) => b.checked)).toBe(true);
  });

  it('says serpiff cannot be used when 同意しない is pressed in a browser', async () => {
    await toConsent();
    await clickAndSettle(button('同意しない'));
    expect(container.textContent).toContain('同意するまでserpiffは使えません');
    expect(steps().getAttribute('aria-label')).toBe('手順 2 / 5');
  });

  it('asks before quitting when 同意しない is pressed in the app', async () => {
    isApp.mockReturnValue(true);
    await toConsent();
    await clickAndSettle(button('同意しない'));
    expect(container.querySelector('[role="alertdialog"]')!.textContent).toContain('serpiffを終了しますか？');
    expect(document.activeElement).toBe(button('キャンセル'));
    expect(quitApp).not.toHaveBeenCalled();
    await clickAndSettle(button('キャンセル'));
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(button('同意しない'));
    expect(quitApp).not.toHaveBeenCalled();
    await clickAndSettle(button('同意しない'));
    await clickAndSettle(button('終了する'));
    expect(quitApp).toHaveBeenCalledTimes(1);
  });

  const toRecordedConsent = async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    await mount();
    await clickAndSettle(button('戻る'));
    expect(boxes().map((b) => b.checked)).toEqual([true, true]);
  };

  it('clears both boxes when 同意しない is pressed on ② reached again in a browser', async () => {
    await toRecordedConsent();
    await clickAndSettle(button('同意しない'));
    expect(container.textContent).toContain('同意するまでserpiffは使えません');
    expect(boxes().map((b) => b.checked)).toEqual([false, false]);
    expect(button('同意して次へ').disabled).toBe(true);
  });

  it('withdraws the recorded agreement when 同意しない is pressed in a browser, and agrees again with a POST', async () => {
    await toRecordedConsent();
    await clickAndSettle(button('同意しない'));
    expect(apiDelete).toHaveBeenCalledWith('/api/consent');
    expect(container.textContent).toContain('同意するまでserpiffは使えません');
    expect(boxes().map((b) => b.checked)).toEqual([false, false]);
    expect(button('同意して次へ').disabled).toBe(true);
    // ② was not rebuilt: the button just pressed is still the one on screen.
    expect(steps().getAttribute('aria-label')).toBe('手順 2 / 5');
    await tickBoth();
    expect(button('同意して次へ').disabled).toBe(false);
    await clickAndSettle(button('同意して次へ'));
    expect(posted('/api/consent')).toBe(1);
    expect(steps().getAttribute('aria-label')).not.toBe('手順 2 / 5');
  });

  it('cannot press 戻る while the withdrawal is in flight', async () => {
    let finish: (s: ConsentStatus) => void = () => {};
    apiDelete.mockReturnValue(new Promise<ConsentStatus>((r) => (finish = r)));
    await toRecordedConsent();
    await clickAndSettle(button('同意しない'));
    expect(button('戻る').disabled).toBe(true);
    await act(async () => finish(FIRST));
    await settle();
    expect(button('戻る').disabled).toBe(false);
  });

  it('cannot press 戻る while the agreement is being recorded', async () => {
    await toConsent();
    await tickBoth();
    let finish: (s: ConsentStatus) => void = () => {};
    apiPost.mockReturnValueOnce(new Promise<ConsentStatus>((r) => (finish = r)));
    await clickAndSettle(button('同意して次へ'));
    expect(button('戻る').disabled).toBe(true);
    await act(async () => finish(AGREED));
    await settle();
  });

  it('starts at ② after a withdrawal and a restart', async () => {
    await toRecordedConsent();
    await clickAndSettle(button('同意しない'));
    expect(deleted()).toBe(1);
    act(() => root.unmount());
    root = createRoot(container);
    qc.clear();
    // The server after the withdrawal: required again, the guide resumes at setup.
    consent = FIRST;
    onboarding = { required: true, step: 'setup' };
    await mount();
    expect(steps().getAttribute('aria-label')).toBe('手順 2 / 5');
    expect(boxes().map((b) => b.checked)).toEqual([false, false]);
  });

  it('keeps the focus on 同意しない after the withdrawal in a browser', async () => {
    await toRecordedConsent();
    const decline = button('同意しない');
    decline.focus();
    await clickAndSettle(decline);
    expect(button('同意しない')).toBe(decline);
    expect(document.activeElement).toBe(decline);
  });

  it('shows the failure and does not say declined when the withdrawal fails in a browser', async () => {
    apiDelete.mockRejectedValue(new ApiError(500, 'disk full'));
    await toRecordedConsent();
    await clickAndSettle(button('同意しない'));
    expect(container.textContent).toContain('同意の取り消しに失敗しました（disk full）');
    expect(container.textContent).not.toContain('同意するまでserpiffは使えません');
    expect(boxes().map((b) => b.checked)).toEqual([false, false]);
  });

  it('cannot press either button while the withdrawal is in flight', async () => {
    let finish: (s: ConsentStatus) => void = () => {};
    apiDelete.mockReturnValue(new Promise<ConsentStatus>((r) => (finish = r)));
    await toRecordedConsent();
    await clickAndSettle(button('同意しない'));
    expect(button('同意しない').disabled).toBe(true);
    expect(button('同意して次へ').disabled).toBe(true);
    await act(async () => finish(FIRST));
    await settle();
    expect(button('同意しない').disabled).toBe(false);
  });

  it('withdraws nothing when 同意しない is pressed on ② that records nothing yet', async () => {
    await toConsent();
    await clickAndSettle(button('同意しない'));
    expect(deleted()).toBe(0);
  });

  it('withdraws before the quit question opens in the app; キャンセル leaves it withdrawn and 終了する only quits', async () => {
    isApp.mockReturnValue(true);
    await toRecordedConsent();
    const decline = button('同意しない');
    decline.focus();
    await clickAndSettle(decline);
    expect(deleted()).toBe(1);
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(quitApp).not.toHaveBeenCalled();
    expect(boxes().map((b) => b.checked)).toEqual([false, false]);
    await clickAndSettle(button('キャンセル'));
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    // ② was not rebuilt: the pressed button is the one that gets the focus back.
    expect(button('同意しない')).toBe(decline);
    expect(document.activeElement).toBe(decline);
    expect(deleted()).toBe(1);
    expect(button('同意して次へ').disabled).toBe(true);
    await tickBoth();
    await clickAndSettle(button('同意して次へ'));
    expect(posted('/api/consent')).toBe(1);
  });

  it('quits on 終了する after the withdrawal, without a second DELETE', async () => {
    isApp.mockReturnValue(true);
    await toRecordedConsent();
    await clickAndSettle(button('同意しない'));
    await clickAndSettle(button('終了する'));
    expect(deleted()).toBe(1);
    expect(quitApp).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(button('終了する').disabled).toBe(true);
    expect(container.textContent).not.toContain('同意するまで');
  });

  it('opens no question and shows the failure when the withdrawal fails in the app', async () => {
    isApp.mockReturnValue(true);
    apiDelete.mockRejectedValue(new ApiError(500, 'disk full'));
    await toRecordedConsent();
    await clickAndSettle(button('同意しない'));
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(quitApp).not.toHaveBeenCalled();
    expect(container.textContent).toContain('同意の取り消しに失敗しました（disk full）');
    expect(container.textContent).not.toContain('同意するまでserpiffは使えません');
  });

  it('says declined on the required ② when quitting fails after the withdrawal', async () => {
    isApp.mockReturnValue(true);
    quitApp.mockResolvedValue(false);
    await toRecordedConsent();
    await clickAndSettle(button('同意しない'));
    await clickAndSettle(button('終了する'));
    expect(deleted()).toBe(1);
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.textContent).toContain('同意するまでserpiffは使えません');
    expect(boxes().map((b) => b.checked)).toEqual([false, false]);
    await tickBoth();
    await clickAndSettle(button('同意して次へ'));
    expect(posted('/api/consent')).toBe(1);
  });

  it('keeps both boxes cleared after キャンセル on the quit question for ② reached again', async () => {
    isApp.mockReturnValue(true);
    await toRecordedConsent();
    await clickAndSettle(button('同意しない'));
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    await clickAndSettle(button('キャンセル'));
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(boxes().map((b) => b.checked)).toEqual([false, false]);
    expect(button('同意して次へ').disabled).toBe(true);
  });

  it('says serpiff cannot be used on ② when quitting failed after the question', async () => {
    isApp.mockReturnValue(true);
    quitApp.mockResolvedValue(false);
    await toConsent();
    await clickAndSettle(button('同意しない'));
    await clickAndSettle(button('終了する'));
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(container.textContent).toContain('同意するまでserpiffは使えません');
    expect(steps().getAttribute('aria-label')).toBe('手順 2 / 5');
  });

  it('cannot decline while ② records the agreement, and drops the question when it moves on', async () => {
    isApp.mockReturnValue(true);
    await toConsent();
    await clickAndSettle(button('同意しない'));
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    await tickBoth();
    let finish: (s: ConsentStatus) => void = () => {};
    apiPost.mockReturnValueOnce(new Promise<ConsentStatus>((r) => (finish = r)));
    await clickAndSettle(button('同意して次へ'));
    expect(button('同意しない').disabled).toBe(true);
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull();
    await act(async () => finish(AGREED));
    await settle();
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(steps().getAttribute('aria-label')).not.toBe('手順 2 / 5');
  });

  it('goes back and forth between ① and ②, with no failure left on show', async () => {
    await toConsent();
    await tickBoth();
    apiPost.mockRejectedValueOnce(new ApiError(500, 'disk full'));
    await clickAndSettle(button('同意して次へ'));
    expect(container.textContent).toContain('同意の記録に失敗しました');
    await clickAndSettle(button('戻る'));
    expect(container.querySelector('h1')!.textContent).toBe('serpiffへようこそ！');
    await clickAndSettle(button('はじめる'));
    expect(steps().getAttribute('aria-label')).toBe('手順 2 / 5');
    expect(container.textContent).not.toContain('同意の記録に失敗しました');
    expect(boxes().every((b) => !b.checked)).toBe(true);
  });

  it('shows ③ when GET /api/setup fails, and holds 次へ', async () => {
    await toConsent();
    await tickBoth();
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/consent') return consent;
      if (path === '/api/onboarding') return onboarding;
      throw new ApiError(500, 'boom');
    });
    await clickAndSettle(button('同意して次へ'));
    await settleUntil(() => container.textContent?.includes('確認できませんでした') === true);
    expect(steps().getAttribute('aria-label')).toBe('手順 3 / 5');
    expect(container.textContent).toContain('確認できませんでした');
    expect(button('次へ').disabled).toBe(true);
    setup = LANGUAGES_MISSING;
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/setup') return setup;
      if (path === '/api/consent') return consent;
      if (path === '/api/lsp/updates') return NO_LSP_UPDATES;
      return onboarding;
    });
    await clickAndSettle(button('再チェック'));
    expect(container.textContent).not.toContain('確認できませんでした');
    expect(button('次へ').disabled).toBe(false);
  });

  it('shows ③ with a line while GET /api/setup is awaited, not a blank window', async () => {
    await toConsent();
    await tickBoth();
    let release: (info: SetupInfo) => void = () => undefined;
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/setup') return new Promise<SetupInfo>((resolve) => (release = resolve));
      if (path === '/api/consent') return consent;
      if (path === '/api/lsp/updates') return NO_LSP_UPDATES;
      return onboarding;
    });
    await clickAndSettle(button('同意して次へ'));
    expect(steps().getAttribute('aria-label')).toBe('手順 3 / 5');
    expect(container.querySelector('[role="status"]')!.textContent).toBe('確認しています…');
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-label')).toBe('確認しています');
    expect(dialog.hasAttribute('aria-labelledby')).toBe(false);
    // No empty footer strip while waiting.
    expect(container.querySelector('button')).toBeNull();
    await act(async () => release(LANGUAGES_MISSING));
    await settle();
    expect(steps().getAttribute('aria-label')).toBe('手順 4 / 5');
  });

  it('records the end once when ⑤ はじめる is pressed twice, and clears a failure on 戻る', async () => {
    consent = AGREED;
    onboarding = { required: true, step: 'setup' };
    await mount();
    await clickAndSettle(button('次へ'));
    apiPost.mockRejectedValueOnce(new Error('disk full'));
    await clickAndSettle(button('はじめる'));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    await clickAndSettle(button('戻る'));
    await clickAndSettle(button('次へ'));
    expect(container.querySelector('[role="alert"]')).toBeNull();

    let finish: (s: OnboardingStatus) => void = () => undefined;
    apiPost.mockImplementation(() => new Promise<OnboardingStatus>((resolve) => (finish = resolve)));
    const start = button('はじめる');
    await clickAndSettle(start);
    expect(start.disabled).toBe(true);
    await click(start);
    // The failed press before, and this one: the second press of this one was not sent.
    expect(posted('/api/onboarding')).toBe(2);
    await act(async () => finish({ required: false, step: 'setup' }));
    await settle();
    expect(container.querySelector('#app')).not.toBeNull();
  });

  it('offers 再試行 when GET /api/onboarding fails, then starts the guide', async () => {
    let fail = true;
    apiGet.mockImplementation(async (path) => {
      if (path === '/api/onboarding' && fail) throw new ApiError(500, 'boom');
      if (path === '/api/consent') return consent;
      if (path === '/api/onboarding') return onboarding;
      throw new Error(`unexpected GET ${path}`);
    });
    await mount();
    expect(container.textContent).toContain('serpiffを読み込めませんでした（boom）');
    expect(container.querySelector('#app')).toBeNull();
    fail = false;
    await clickAndSettle(button('再試行'));
    expect(container.querySelector('h1')!.textContent).toBe('serpiffへようこそ！');
  });
});

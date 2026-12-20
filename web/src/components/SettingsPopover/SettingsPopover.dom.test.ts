// @vitest-environment happy-dom
//
// `SettingsPopover` (docs/design.md §7 "テーマ", §23 "設定の保存", §24 "AI のコメントの見出し",
// §44 "表示の言語"): the server-side checkboxes and the Language select each show the
// server's value and send only their own key on a change; the per-device settings
// change the store, not the server.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '../../api/queries';
import { useAppStore } from '../../store';
import type { Settings } from '../../api/types';
import { registerPressAttachment } from '../../lib/searchBar';
import { en } from '../../i18n/en';
import { LanguageBridge } from '../../i18n/LanguageBridge';
import { SettingsPopover } from './SettingsPopover';

const apiGet = vi.fn<(path: string) => Promise<unknown>>();
const apiPut = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
vi.mock('../../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/client')>()),
  apiGet: (path: string) => apiGet(path),
  apiPut: (path: string, body: unknown) => apiPut(path, body),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

beforeEach(() => {
  useAppStore.setState({ language: 'en' });
  apiGet.mockReset();
  apiPut.mockReset();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function mount(settings: Settings) {
  apiGet.mockResolvedValue(settings);
  qc.setQueryData(keys.settings(), settings);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(SettingsPopover, { anchorRef: createRef<HTMLButtonElement>(), onClose: () => {} }),
      ),
    );
  });
}

async function mountDevelop(settings: Settings) {
  apiGet.mockResolvedValue(settings);
  qc.setQueryData(keys.settings(), settings);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(SettingsPopover, { anchorRef: createRef<HTMLButtonElement>(), onClose: () => {}, develop: true, onOpenRepositorySettings: () => {} }),
      ),
    );
  });
}

async function mountWithBridge(settings: Settings) {
  apiGet.mockResolvedValue(settings);
  qc.setQueryData(keys.settings(), settings);
  qc.setQueryData(keys.language(), { language: settings.language });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(LanguageBridge),
        createElement(SettingsPopover, { anchorRef: createRef<HTMLButtonElement>(), onClose: () => {} }),
      ),
    );
  });
}

function languageLabels() {
  const select = container.querySelector('#settings-popover-language') as HTMLSelectElement;
  return [container.querySelector(`label[for="${select.id}"]`)?.textContent, select.options[0]!.textContent];
}

function checkbox(label: string): HTMLInputElement {
  const row = [...container.querySelectorAll('label')].find((l) => l.textContent?.includes(label));
  return row!.querySelector('input') as HTMLInputElement;
}

describe('SettingsPopover', () => {
  it('shows the AI heading checkbox off by default, with what it adds', async () => {
    await mount({ auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'en' });
    expect(checkbox('Add an AI heading to accepted Claude suggestions').checked).toBe(false);
    expect(container.textContent).toContain('### 🤖 AI-generated comment');
    expect(container.textContent).toContain('### 🤖 AIによるコメント');
  });

  it('shows the server value', async () => {
    await mount({ auto_view_generated: true, suggestion_ai_heading: true, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'en' });
    expect(checkbox('Add an AI heading').checked).toBe(true);
    expect(checkbox('Mark generated files as viewed').checked).toBe(true);
  });

  it('a click sends only the heading key', async () => {
    apiPut.mockResolvedValue({ auto_view_generated: false, suggestion_ai_heading: true, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'en' });
    await mount({ auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'en' });
    await act(async () => {
      checkbox('Add an AI heading').click();
    });
    expect(apiPut).toHaveBeenCalledWith('/api/settings', { suggestion_ai_heading: true });
  });

  // Issue #1033: the automatic language server update check, on by default.
  it('shows the language server update check from the server and sends only its key', async () => {
    apiPut.mockResolvedValue({ auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: false, ui_language: 'en', voice_language: 'auto', language: 'en' });
    await mount({ auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'en' });
    expect(checkbox('Check for language server updates').checked).toBe(true);
    await act(async () => {
      checkbox('Check for language server updates').click();
    });
    expect(apiPut).toHaveBeenCalledWith('/api/settings', { lsp_update_check: false });
  });

  it('shows the language server update check off when the server says so', async () => {
    await mount({ auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: false, ui_language: 'en', voice_language: 'auto', language: 'en' });
    expect(checkbox('Check for language server updates').checked).toBe(false);
  });

  // Issue #489: a per-device store setting (not the server's), on by default.
  it('toggles the +/- signs setting in the store, not the server', async () => {
    useAppStore.setState({ showDiffSigns: true });
    await mount({ auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'en' });
    expect(checkbox('Show +/\u2212 signs').checked).toBe(true);
    await act(async () => {
      checkbox('Show +/\u2212 signs').click();
    });
    expect(useAppStore.getState().showDiffSigns).toBe(false);
    expect(checkbox('Show +/\u2212 signs').checked).toBe(false);
    expect(apiPut).not.toHaveBeenCalled();
    useAppStore.setState({ showDiffSigns: true });
  });

  // Issue #201: a per-device store setting, off by default.
  it('toggles the whitespace setting in the store, not the server', async () => {
    useAppStore.setState({ showWhitespace: false });
    await mount({ auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'en' });
    expect(checkbox('Show whitespace').checked).toBe(false);
    await act(async () => {
      checkbox('Show whitespace').click();
    });
    expect(useAppStore.getState().showWhitespace).toBe(true);
    expect(checkbox('Show whitespace').checked).toBe(true);
    expect(apiPut).not.toHaveBeenCalled();
    useAppStore.setState({ showWhitespace: false });
  });

  // Issues #489 / #493: the diff palette, a per-device store setting, Default at first.
  it('selects the diff palette in the store, not the server, and the hint follows', async () => {
    useAppStore.setState({ diffPalette: 'default' });
    await mount({ auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'en' });
    const select = container.querySelector('select') as HTMLSelectElement;
    expect(container.querySelector(`label[for="${select.id}"]`)?.textContent).toBe('Diff colors');
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ['default', 'Default'],
      ['pd', 'Protanopia & deuteranopia'],
      ['tritan', 'Tritanopia'],
    ]);
    const hint = () => document.getElementById(select.getAttribute('aria-describedby')!)?.textContent;
    expect(select.value).toBe('default');
    expect(hint()).toBe('Green for added, red for removed');
    const choose = async (value: string) => {
      await act(async () => {
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    await choose('pd');
    expect(useAppStore.getState().diffPalette).toBe('pd');
    expect(hint()).toBe('Blue for added, orange for removed');
    await choose('tritan');
    expect(useAppStore.getState().diffPalette).toBe('tritan');
    expect(hint()).toBe('Blue for added, red for removed');
    expect(apiPut).not.toHaveBeenCalled();
    useAppStore.setState({ diffPalette: 'default' });
  });

  // Issue #548 (docs/design.md §44): the display language, a server-side setting, last row.
  it('shows the language row last, with the server value, and sends only ui_language', async () => {
    apiPut.mockResolvedValue({ auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'ja', voice_language: 'auto', language: 'ja' });
    await mount({ auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'en' });
    const select = container.querySelector('#settings-popover-language') as HTMLSelectElement;
    expect(container.querySelector(`label[for="${select.id}"]`)?.textContent).toBe('Language');
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ['auto', 'Auto'],
      ['en', 'English'],
      ['ja', '日本語'],
    ]);
    expect(select.value).toBe('en');
    await act(async () => {
      select.value = 'ja';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(apiPut).toHaveBeenCalledWith('/api/settings', { ui_language: 'ja' });
  });

  // Issue #548 (docs/design.md §44): the server's `language` (`GET /api/language`) reaches the store, and the row follows it.
  it('follows the server language: ja shows 言語 / 自動, back to en shows Language / Auto', async () => {
    await mountWithBridge({ auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'ja', voice_language: 'auto', language: 'ja' });
    expect(useAppStore.getState().language).toBe('ja');
    expect(languageLabels()).toEqual(['言語', '自動']);
    expect(container.querySelector('option[lang="ja"]')?.textContent).toBe('日本語');
    const en: Settings = { auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'en' };
    apiGet.mockResolvedValue(en);
    await act(async () => {
      qc.setQueryData(keys.settings(), en);
      qc.setQueryData(keys.language(), { language: 'en' });
      // react-query notifies observers on a timer
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(useAppStore.getState().language).toBe('en');
    expect(languageLabels()).toEqual(['Language', 'Auto']);
  });

  it('takes an unknown server language as en', async () => {
    await mountWithBridge({ auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'fr' as never });
    expect(useAppStore.getState().language).toBe('en');
    expect(languageLabels()).toEqual(['Language', 'Auto']);
  });

  it('disables the language select until the settings are read', async () => {
    apiGet.mockReturnValue(new Promise(() => {}));
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(SettingsPopover, { anchorRef: createRef<HTMLButtonElement>(), onClose: () => {} }),
        ),
      );
    });
    expect((container.querySelector('#settings-popover-language') as HTMLSelectElement).disabled).toBe(true);
  });
});

describe('SettingsPopover outside presses (Issue #978, §48)', () => {
  const settings = { ai_heading: false, ui_language: null } as unknown as Settings;

  async function mountClosing(onClose: () => void) {
    apiGet.mockResolvedValue(settings);
    qc.setQueryData(keys.settings(), settings);
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(SettingsPopover, { anchorRef: createRef<HTMLButtonElement>(), onClose }),
        ),
      );
    });
  }
  const pressOn = (el: Element) =>
    act(async () => {
      el.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });

  it('closes on a press outside, but not on a dialog layer above', async () => {
    const onClose = vi.fn();
    await mountClosing(onClose);
    const above = document.createElement('div');
    above.setAttribute('data-modal-layer', '');
    document.body.appendChild(above);
    try {
      await pressOn(above);
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      above.remove();
    }
    await pressOn(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not close on a press on an attachment (emoji candidates) of a text box in a dialog above', async () => {
    const onClose = vi.fn();
    await mountClosing(onClose);
    const above = document.createElement('div');
    above.setAttribute('data-modal-layer', '');
    const textarea = document.createElement('textarea');
    above.appendChild(textarea);
    const candidates = document.createElement('div');
    candidates.innerHTML = '<div id="row">:tada:</div>';
    document.body.append(above, candidates);
    const unregister = registerPressAttachment(candidates, textarea);
    try {
      await pressOn(candidates.firstElementChild!);
      expect(onClose).not.toHaveBeenCalled();
      unregister();
      await pressOn(candidates.firstElementChild!);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
      above.remove();
      candidates.remove();
    }
  });
});

// Issue #999 (docs/design.md §45「見つけやすくする」).
describe('SettingsPopover Repository settings…', () => {
  const SETTINGS_EN: Settings = { auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'en' };
  const entry = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Repository settings…');

  async function mountWith(props: { onClose: () => void; onOpenRepositorySettings?: () => void }) {
    apiGet.mockResolvedValue(SETTINGS_EN);
    qc.setQueryData(keys.settings(), SETTINGS_EN);
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: qc }, createElement(SettingsPopover, { anchorRef: createRef<HTMLButtonElement>(), ...props })),
      );
    });
  }

  it('is not drawn without a repository to open', async () => {
    await mountWith({ onClose: () => {} });
    expect(entry()).toBeUndefined();
  });

  it('closes the popover, then opens the dialog', async () => {
    const calls: string[] = [];
    await mountWith({ onClose: () => calls.push('close'), onOpenRepositorySettings: () => calls.push('open') });
    await act(async () => entry()!.click());
    expect(calls).toEqual(['close', 'open']);
  });
});

// docs/design.md §83: the Develop mode's form shows the rows that work there, in Review's order, with the rest left out.
describe('SettingsPopover in the Develop form', () => {
  const settings: Settings = { auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'en' };

  it('shows theme, diff colors, signs, whitespace, language and the voice rows, in that order', async () => {
    await mountDevelop(settings);
    const text = container.textContent ?? '';
    const labels = ['Theme', 'Diff colors', 'Show +/− signs', 'Show whitespace', 'Language', 'Voice input language', 'Voice input model'];
    const at = labels.map((l) => text.indexOf(l));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('leaves out generated files, the AI heading, the language server check and the repository settings', async () => {
    await mountDevelop(settings);
    const text = container.textContent ?? '';
    for (const key of ['settings.autoViewGenerated', 'settings.aiHeading', 'settings.lspUpdateCheck', 'settings.repoSettings'] as const) {
      expect(text).not.toContain(en[key]);
    }
    // The same texts are there in the Review form (with a repository settings entry), so the check above is not an empty one.
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(SettingsPopover, { anchorRef: createRef<HTMLButtonElement>(), onClose: () => {}, onOpenRepositorySettings: () => {} }),
        ),
      );
    });
    const review = container.textContent ?? '';
    for (const key of ['settings.autoViewGenerated', 'settings.aiHeading', 'settings.lspUpdateCheck', 'settings.repoSettings'] as const) {
      expect(review).toContain(en[key]);
    }
  });

  it('tells that the settings could not be read, in the form that has no row for it', async () => {
    apiGet.mockRejectedValue(new Error('down'));
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(SettingsPopover, { anchorRef: createRef<HTMLButtonElement>(), onClose: () => {}, develop: true }),
        ),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.textContent).toContain(en['settings.loadFailed']);
  });
});

// docs/design.md §94: over a remote connection only this device's own settings are offered.
describe('SettingsPopover over a remote connection', () => {
  const SETTINGS_EN: Settings = { auto_view_generated: false, suggestion_ai_heading: false, lsp_update_check: true, ui_language: 'en', voice_language: 'auto', language: 'en' };
  const serverRows = [en['settings.autoViewGenerated'], en['settings.aiHeading'], en['settings.lspUpdateCheck'], en['settings.language'], en['settings.voiceLanguage'], en['settings.voiceModel']];
  afterEach(() => vi.unstubAllGlobals());

  it('offers the server settings and Repository settings… on a local page', async () => {
    await mount(SETTINGS_EN);
    for (const label of serverRows) expect(container.textContent, label).toContain(label);
  });

  it('keeps the theme, colors, signs and whitespace, and drops the server settings', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    await mount(SETTINGS_EN);
    for (const label of [en['settings.theme'], en['settings.diffColors'], en['settings.showSigns'], en['settings.showWhitespace']]) expect(container.textContent, label).toContain(label);
    for (const label of serverRows) expect(container.textContent, label).not.toContain(label);
  });

  const mountWithRepo = async () => {
    apiGet.mockResolvedValue(SETTINGS_EN);
    qc.setQueryData(keys.settings(), SETTINGS_EN);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SettingsPopover, { anchorRef: createRef<HTMLButtonElement>(), onClose: () => {}, onOpenRepositorySettings: () => {} })));
    });
  };
  const repoEntry = () => [...container.querySelectorAll('button')].some((b) => b.textContent === 'Repository settings…');

  it('has the Repository settings… entry with the same props on a local page', async () => {
    await mountWithRepo();
    expect(repoEntry()).toBe(true);
  });

  it('has no Repository settings… entry even when a repository is given', async () => {
    vi.stubGlobal('location', { ...window.location, hostname: 'mac.tail1234.ts.net' });
    apiGet.mockResolvedValue(SETTINGS_EN);
    qc.setQueryData(keys.settings(), SETTINGS_EN);
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: qc }, createElement(SettingsPopover, { anchorRef: createRef<HTMLButtonElement>(), onClose: () => {}, onOpenRepositorySettings: () => {} })));
    });
    expect([...container.querySelectorAll('button')].some((b) => b.textContent === 'Repository settings…')).toBe(false);
  });
});

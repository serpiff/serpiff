// @vitest-environment happy-dom
//
// `HelpOverlay` in Japanese (Issue #856, docs/design.md §44 "web の残りの文言"): the headings, the group
// names and the descriptions read the dictionary's `ja` side; the key names stay as they are.
// The English side is in `HelpOverlay.dom.test.ts`.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useAppStore } from '../../store';
import { HelpOverlay } from './HelpOverlay';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useAppStore.setState({ language: 'ja', helpOpen: true });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ language: 'en', helpOpen: false });
});

describe('HelpOverlay in Japanese', () => {
  it('shows the headings, the group names and the descriptions in Japanese', () => {
    act(() => root.render(createElement(HelpOverlay)));
    const text = container.textContent ?? '';
    expect(text).toContain('キーボードショートカット');
    expect(text).toContain('全般');
    expect(text).toContain('検索バー');
    expect(text).toContain('次のファイル / 前のファイル');
    expect(container.querySelector('button[aria-label="閉じる"]')).not.toBeNull();
    // The key names are not translated.
    expect([...container.querySelectorAll('kbd')].map((k) => k.textContent)).toContain('Shift+T');
  });
});

// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { SETUP_OK } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { RequiredCommandList } from './RequiredCommandList';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('RequiredCommandList', () => {
  afterEach(() => useAppStore.setState({ language: 'en' }));

  it('writes the guidance as whole Japanese sentences, with no space around the command', async () => {
    useAppStore.setState({ language: 'ja' });
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(RequiredCommandList, {
          info: { ...SETUP_OK, ready: false, gh: { state: 'not_logged_in', version: '2.62.0', token_source: 'gh' } },
        }),
      );
    });
    const items = [...container.querySelectorAll('li')].map((li) => li.textContent);
    expect(items[1]).toBe('✕gh2.62.0・未ログインターミナルでgh auth loginを実行してから、再チェックしてください');
    act(() => root.unmount());
  });
});

// @vitest-environment happy-dom
//
// `ToastStack`: a toast with a `textKey` is drawn in the language at the time of drawing (docs/design.md §107: the Review-only notice is raised before
// `GET /api/language` has answered); one without keeps its `text`.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { ja } from '../../i18n/ja';
import { useAppStore } from '../../store';
import { ToastStack } from './ToastStack';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState({ toasts: [], language: 'en' });
});

describe('ToastStack', () => {
  it('translates a keyed toast when the language changes while it is up, and leaves a plain one', () => {
    useAppStore.setState({
      language: 'en',
      toasts: [
        { id: 1, tone: 'info', text: 'english at push time', textKey: 'reviewOnly.developUnavailable' },
        { id: 2, tone: 'info', text: 'plain text' },
      ],
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(createElement(ToastStack)));
    const texts = () => [...container.querySelectorAll('[role="status"] > span:first-child')].map((e) => e.textContent);
    expect(texts()[0]).toContain('Develop');
    expect(texts()[0]).not.toBe('english at push time');
    act(() => useAppStore.setState({ language: 'ja' }));
    expect(texts()).toEqual([ja['reviewOnly.developUnavailable'], 'plain text']);
  });
});

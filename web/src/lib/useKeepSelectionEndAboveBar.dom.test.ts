// @vitest-environment happy-dom
//
// The narrow selection bar covers the pane's bottom; the end line of the selection is scrolled up by what is hidden, however
// much that is, like the main diff always did (docs/design.md §92).
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';

import { useKeepSelectionEndAboveBar } from './useRangeGestures';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each([
  ['a row cut off by 12px', 768, 16],
  ['a wrapped line cut off by 30px', 786, 34],
  ['a row cut off by 100px', 856, 104],
])('%s becomes fully visible', async (_name, bottom, scrollTop) => {
  const pane = document.createElement('div');
  const el = document.createElement('div');
  pane.getBoundingClientRect = () => ({ top: 0, bottom: 756 }) as DOMRect;
  el.getBoundingClientRect = () => ({ top: bottom - 20, bottom }) as DOMRect;
  const C = () => {
    useKeepSelectionEndAboveBar(true, 1, () => el, () => pane);
    return null;
  };
  const root = createRoot(document.createElement('div'));
  await act(async () => {
    root.render(createElement(C));
    await new Promise((r) => setTimeout(r, 50));
  });
  expect(pane.scrollTop).toBe(scrollTop);
  act(() => root.unmount());
});

it('does not scroll a line that is above the bottom edge', async () => {
  const pane = document.createElement('div');
  const el = document.createElement('div');
  pane.getBoundingClientRect = () => ({ top: 0, bottom: 756 }) as DOMRect;
  el.getBoundingClientRect = () => ({ top: 700, bottom: 720 }) as DOMRect;
  const C = () => {
    useKeepSelectionEndAboveBar(true, 1, () => el, () => pane);
    return null;
  };
  const root = createRoot(document.createElement('div'));
  await act(async () => {
    root.render(createElement(C));
    await new Promise((r) => setTimeout(r, 50));
  });
  expect(pane.scrollTop).toBe(0);
  act(() => root.unmount());
});

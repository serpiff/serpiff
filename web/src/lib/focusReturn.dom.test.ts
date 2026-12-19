// @vitest-environment happy-dom
//
// `useFocusReturn` under StrictMode (mount, stand-in cleanup, mount again with the DOM in place).

import { StrictMode, act, createElement, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { useFocusReturn } from './focusReturn';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Dialog({ remembers = true, label }: { remembers?: boolean; label?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const remember = useFocusReturn(true, ref);
  useEffect(() => {
    if (remembers) remember();
    btnRef.current?.focus();
  }, [remember, remembers]);
  // eslint-disable-next-line react-hooks/refs -- a ref prop, not a read during render
  return createElement('div', { ref }, createElement('button', { ref: btnRef, id: label }));
}

describe('useFocusReturn', () => {
  it('keeps the first focused element through StrictMode and returns to it on unmount', async () => {
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(StrictMode, null, createElement(Dialog))));
    expect(document.activeElement).not.toBe(outside);
    await act(async () => root.render(null));
    expect(document.activeElement).toBe(outside);
    root.unmount();
    host.remove();
    outside.remove();
  });

  it('does not take the focus back from another element when it closes', async () => {
    const outside = document.createElement('button');
    const other = document.createElement('button');
    document.body.append(outside, other);
    outside.focus();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(Dialog)));
    other.focus();
    await act(async () => root.render(null));
    expect(document.activeElement).toBe(other);
    root.unmount();
    host.remove();
    outside.remove();
    other.remove();
  });

  it('does nothing on close when it never took the focus', async () => {
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(Dialog, { remembers: false })));
    (document.activeElement as HTMLElement).blur();
    await act(async () => root.render(null));
    expect(document.activeElement).toBe(document.body);
    root.unmount();
    host.remove();
    outside.remove();
  });

  function mount() {
    const host = document.createElement('div');
    document.body.appendChild(host);
    return { host, root: createRoot(host) };
  }

  it('returns to the lower dialog\'s target when the lower one closes first', async () => {
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    const lower = mount();
    const upper = mount();
    await act(async () => lower.root.render(createElement(Dialog, { label: 'lower' })));
    await act(async () => upper.root.render(createElement(Dialog, { label: 'upper' })));
    await act(async () => lower.root.render(null));
    await act(async () => upper.root.render(null));
    expect(document.activeElement).toBe(outside);
    lower.root.unmount();
    upper.root.unmount();
    lower.host.remove();
    upper.host.remove();
    outside.remove();
  });

  it('follows a three-level chain when the middle and lower close first', async () => {
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    const dialogs = [mount(), mount(), mount()];
    for (const [i, d] of dialogs.entries()) {
      await act(async () => d.root.render(createElement(Dialog, { label: `d${i}` })));
    }
    await act(async () => dialogs[1].root.render(null));
    await act(async () => dialogs[0].root.render(null));
    expect(document.activeElement).toBe(document.getElementById('d2'));
    await act(async () => dialogs[2].root.render(null));
    expect(document.activeElement).toBe(outside);
    for (const d of dialogs) {
      d.root.unmount();
      d.host.remove();
    }
    outside.remove();
  });

  it('leaves the focus on <body> when every element of the chain is gone', async () => {
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    const lower = mount();
    const upper = mount();
    await act(async () => lower.root.render(createElement(Dialog, { label: 'lower' })));
    await act(async () => upper.root.render(createElement(Dialog, { label: 'upper' })));
    await act(async () => lower.root.render(null));
    outside.remove();
    await act(async () => upper.root.render(null));
    expect(document.activeElement).toBe(document.body);
    lower.root.unmount();
    upper.root.unmount();
    lower.host.remove();
    upper.host.remove();
  });

  it('keeps a StrictMode-wrapped lower dialog held so it returns to its target when closed first', async () => {
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    const lower = mount();
    const upper = mount();
    await act(async () =>
      lower.root.render(createElement(StrictMode, null, createElement(Dialog, { label: 'lower' }))),
    );
    await act(async () => upper.root.render(createElement(Dialog, { label: 'upper' })));
    await act(async () => lower.root.render(null));
    await act(async () => upper.root.render(null));
    expect(document.activeElement).toBe(outside);
    lower.root.unmount();
    upper.root.unmount();
    lower.host.remove();
    upper.host.remove();
    outside.remove();
  });

  describe('a button pressed by the click that opens the dialog (docs/design.md §48)', () => {
    // A synthetic click() does not move the focus, the same as a real click in WebKit.
    function Opener({ open, onOpen }: { open: boolean; onOpen: () => void }) {
      return createElement(
        'div',
        null,
        createElement('button', { id: 'opener', onClick: onOpen }),
        open ? createElement(Dialog, { label: 'dlg' }) : null,
      );
    }
    function setup() {
      const h = mount();
      let setOpen: (v: boolean) => void = () => {};
      function Host() {
        const [open, set] = useState(false);
        useEffect(() => {
          setOpen = set;
        }, [set]);
        return createElement(Opener, { open, onOpen: () => set(true) });
      }
      return { ...h, Host, setOpen: (v: boolean) => setOpen(v) };
    }

    it('returns to the pressed button when the focus was on <body>, without focusing it on open', async () => {
      const t = setup();
      await act(async () => t.root.render(createElement(t.Host)));
      const btn = document.getElementById('opener') as HTMLButtonElement;
      await act(async () => btn.click());
      expect(document.getElementById('dlg')).not.toBeNull();
      expect(document.activeElement).toBe(document.getElementById('dlg')); // the dialog took it, not the button
      await act(async () => t.setOpen(false));
      expect(document.activeElement).toBe(btn);
      t.root.unmount();
      t.host.remove();
    });

    it('does not move the focus to a button that opens nothing', async () => {
      const h = mount();
      await act(async () => h.root.render(createElement('button', { id: 'plain' })));
      const btn = document.getElementById('plain') as HTMLButtonElement;
      await act(async () => btn.click());
      expect(document.activeElement).not.toBe(btn);
      expect(document.activeElement).toBe(document.body);
      h.root.unmount();
      h.host.remove();
    });

    it('does not use the button for a dialog opened by a key after the click\'s task', async () => {
      const t = setup();
      await act(async () => t.root.render(createElement(t.Host)));
      const btn = document.getElementById('opener') as HTMLButtonElement;
      act(() => btn.click());
      await act(async () => t.setOpen(false));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      (document.activeElement as HTMLElement).blur();
      await act(async () => t.setOpen(true));
      await act(async () => t.setOpen(false));
      expect(document.activeElement).toBe(document.body);
      t.root.unmount();
      t.host.remove();
    });

    it('keeps the focused input as the target when the focus is not on <body>', async () => {
      const input = document.createElement('input');
      document.body.appendChild(input);
      input.focus();
      const t = setup();
      await act(async () => t.root.render(createElement(t.Host)));
      input.focus();
      await act(async () => (document.getElementById('opener') as HTMLButtonElement).click());
      await act(async () => t.setOpen(false));
      expect(document.activeElement).toBe(input);
      t.root.unmount();
      t.host.remove();
      input.remove();
    });

    it('continues the chain when the pressed button is inside another open dialog', async () => {
      const outside = document.createElement('button');
      document.body.appendChild(outside);
      outside.focus();
      const lower = mount();
      await act(async () => lower.root.render(createElement(Dialog, { label: 'lower' })));
      const lowerBtn = document.getElementById('lower') as HTMLButtonElement;
      lowerBtn.blur(); // WebKit: the click leaves the focus on <body>
      const upper = mount();
      function Upper() {
        const [open, set] = useState(false);
        useEffect(() => {
          (window as unknown as { openUpper: () => void }).openUpper = () => set(true);
        });
        return createElement(
          'div',
          null,
          open ? createElement(Dialog, { label: 'upper' }) : null,
        );
      }
      await act(async () => upper.root.render(createElement(Upper)));
      lowerBtn.addEventListener('click', () => (window as unknown as { openUpper: () => void }).openUpper());
      await act(async () => lowerBtn.click());
      expect(document.getElementById('upper')).not.toBeNull();
      await act(async () => lower.root.render(null));
      await act(async () => upper.root.render(null));
      expect(document.activeElement).toBe(outside);
      lower.root.unmount();
      upper.root.unmount();
      lower.host.remove();
      upper.host.remove();
      outside.remove();
      delete (window as unknown as { openUpper?: () => void }).openUpper;
    });
  });
});

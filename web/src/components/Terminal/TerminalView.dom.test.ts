// @vitest-environment happy-dom
//
// `TerminalView`'s connection policy for a session that may have no worktree (docs/design.md §27
// 「プロトコル」, §42 「割り当て」): the first connect and the automatic
// reconnects are plain, only the reader's click adds `&open=1`, and the server's `{"type":"preparing"}` frame shows `Preparing worktree…` until
// output arrives. xterm is replaced by a stub; the WebSocket is a fake.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const titleHandlers: Array<(title: string) => void> = [];
const focusCalls = vi.hoisted(() => ({ n: 0 }));
const links = vi.hoisted(() => ({
  options: [] as Array<{ linkHandler: { activate: (e: unknown, uri: string) => void } }>,
  addons: [] as unknown[],
  follow: vi.fn(),
}));
vi.mock('../../lib/externalLinkClick', () => ({ followExternalLink: links.follow }));
vi.mock('@xterm/addon-web-links', () => ({
  WebLinksAddon: class {
    handler: unknown;
    opts: unknown;
    constructor(handler: unknown, opts: unknown) {
      this.handler = handler;
      this.opts = opts;
    }
  },
}));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    constructor(options: never) {
      links.options.push(options);
    }
    loadAddon(addon: unknown) {
      links.addons.push(addon);
    }
    open() {}
    attachCustomKeyEventHandler() {}
    write(_data: unknown, cb?: () => void) {
      cb?.();
    }
    focus() {
      focusCalls.n += 1;
    }
    dispose() {}
    onData() {
      return { dispose() {} };
    }
    onBinary() {
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
    onTitleChange(handler: (title: string) => void) {
      titleHandlers.push(handler);
      return { dispose() {} };
    }
    // `trackPrompt` (OSC 133); no prompt is ever marked here
    parser = { registerOscHandler: () => ({ dispose() {} }) };
    buffer = { active: { baseY: 0, cursorY: 0 } };
    registerMarker() {
      return undefined;
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

import { WebLinksAddon } from '@xterm/addon-web-links';
import { TERMINAL_URL_REGEX } from '../../lib/terminalLinks';
import type { FirstInput } from './TerminalPanes';
import { TerminalView } from './TerminalView';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSocket {
  static instances: FakeSocket[] = [];
  static OPEN = 1;
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }
  sent: unknown[] = [];
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {}
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  message(data: unknown) {
    this.onmessage?.({ data });
  }
  close_(code: number, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

let container: HTMLDivElement;
let root: Root;
let viewProps: Partial<Parameters<typeof TerminalView>[0]> = {};

async function mount(props: typeof viewProps = {}) {
  viewProps = props;
  await act(async () => {
    root.render(createElement(TerminalView, { sessionId: 7, shellId: 's1', token: 'tok', ...viewProps }));
  });
  await act(async () => vi.advanceTimersByTime(1));
}

beforeEach(async () => {
  viewProps = {};
  focusCalls.n = 0;
  titleHandlers.length = 0;
  links.options.length = 0;
  links.addons.length = 0;
  links.follow.mockClear();
  vi.useFakeTimers();
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(TerminalView, { sessionId: 7, shellId: 's1', token: 'tok', ...viewProps }));
  });
  await act(async () => vi.advanceTimersByTime(1));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('TerminalView links (#1495)', () => {
  const click = (metaKey: boolean) => ({ metaKey, button: 0, detail: 1 });

  it('opens an OSC 8 link on Cmd+click only, through followExternalLink', () => {
    const { activate } = links.options[0].linkHandler;
    activate(click(false), 'https://x.com/a');
    expect(links.follow).not.toHaveBeenCalled();
    activate(click(true), 'https://x.com/a');
    expect(links.follow).toHaveBeenCalledWith('https://x.com/a');
  });

  it('loads the web-links addon with the same handler', () => {
    const addon = links.addons.find((a) => a instanceof WebLinksAddon) as unknown as { handler: (e: unknown, uri: string) => void };
    expect(addon).toBeDefined();
    expect((addon as unknown as { opts: unknown }).opts).toEqual({ urlRegex: TERMINAL_URL_REGEX });
    addon.handler(click(true), 'https://x.com/b');
    expect(links.follow).toHaveBeenCalledWith('https://x.com/b');
  });
});

const last = () => FakeSocket.instances[FakeSocket.instances.length - 1];

describe('TerminalView and worktree assignment', () => {
  it('connects plain the first time (no open=1)', () => {
    expect(FakeSocket.instances).toHaveLength(1);
    expect(FakeSocket.instances[0].url).toContain('/api/sessions/7/terminal?shell=s1&token=tok');
    expect(FakeSocket.instances[0].url).not.toContain('open=1');
  });

  it('shows Preparing worktree… on the preparing frame, until output arrives', async () => {
    await act(async () => last().open());
    await act(async () => last().message('{"type":"preparing"}'));
    expect(container.textContent).toContain('Preparing worktree…');
    await act(async () => last().message(new ArrayBuffer(4)));
    expect(container.textContent).not.toContain('Preparing worktree…');
  });

  it('also clears it on the replayed marker', async () => {
    await act(async () => last().open());
    await act(async () => last().message('{"type":"preparing"}'));
    await act(async () => last().message('{"type":"replayed"}'));
    expect(container.textContent).not.toContain('Preparing worktree…');
  });

  it('reconnects automatically, still plain, after a drop', async () => {
    await act(async () => last().open());
    await act(async () => last().close_(1006));
    await act(async () => vi.advanceTimersByTime(1000));
    expect(FakeSocket.instances).toHaveLength(2);
    expect(last().url).not.toContain('open=1');
  });

  it.each(['The session has no worktree', 'The worktree was given to another session'])(
    'shows "%s" on a 1011 close, does not retry, and a click reconnects with open=1',
    async (reason) => {
      await act(async () => last().open());
      await act(async () => last().close_(1011, reason));
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(FakeSocket.instances).toHaveLength(1);
      const strip = [...container.querySelectorAll('button')].find((b) => b.textContent === `${reason} — click to reconnect`);
      expect(strip).toBeDefined();
      await act(async () => strip!.click());
      expect(FakeSocket.instances).toHaveLength(2);
      expect(last().url).toMatch(/&open=1$/);
    },
  );
});

describe('TerminalView first input (docs/design.md §47)', () => {
  const text = (data: unknown) => new TextDecoder().decode(data as Uint8Array);
  const inputs = (sock: FakeSocket) => sock.sent.filter((d) => typeof d !== 'string').map(text);
  const LOGIN = 'claude auth login\r';

  async function mountWith(firstInput: FirstInput) {
    await act(async () => root.unmount());
    root = createRoot(container);
    FakeSocket.instances = [];
    await mount({ firstInput });
  }
  // The panel's Map for one shell: the text stays until consumed.
  const held = (v: string | null = LOGIN) => {
    const f = { value: v, peek: vi.fn(() => f.value), consume: vi.fn(() => void (f.value = null)) };
    return f;
  };
  const once = (v: string) => held(v);
  const output = () => act(async () => last().message(new ArrayBuffer(4)));
  const advance = (ms: number) => act(async () => vi.advanceTimersByTime(ms));

  it('waits for the prompt and 300ms of quiet, then types it as a binary frame', async () => {
    await mountWith(once(LOGIN));
    await act(async () => last().open());
    await act(async () => last().message('{"type":"replayed"}'));
    await advance(299);
    expect(inputs(last())).toEqual([]);
    await output();
    await advance(200);
    await output(); // output keeps coming: the quiet period starts over
    await advance(299);
    expect(inputs(last())).toEqual([]);
    await advance(1);
    expect(inputs(last())).toEqual([LOGIN]);
    expect(last().sent.some((d) => d instanceof Uint8Array)).toBe(true);
    await advance(10_000);
    expect(inputs(last())).toEqual([LOGIN]);
  });

  it('types it after 5s even when the output never stops or never comes', async () => {
    await mountWith(once(LOGIN));
    await act(async () => last().open());
    await act(async () => last().message('{"type":"replayed"}'));
    for (let i = 0; i < 49; i += 1) {
      await advance(100);
      await output();
    }
    expect(inputs(last())).toEqual([]);
    await advance(100);
    expect(inputs(last())).toEqual([LOGIN]);

    await mountWith(once(LOGIN));
    await act(async () => last().open());
    await act(async () => last().message('{"type":"replayed"}'));
    await advance(4999);
    expect(inputs(last())).toEqual([]);
    await advance(1);
    expect(inputs(last())).toEqual([LOGIN]);
  });

  it('does not type it again after a reconnect', async () => {
    await mountWith(once(LOGIN));
    await act(async () => last().open());
    await act(async () => last().message('{"type":"replayed"}'));
    await output();
    await advance(300);
    await act(async () => last().close_(1006));
    await advance(1000);
    expect(FakeSocket.instances).toHaveLength(2);
    await act(async () => last().open());
    await act(async () => last().message('{"type":"replayed"}'));
    await output();
    await advance(6000);
    expect(inputs(FakeSocket.instances[0])).toEqual([LOGIN]);
    expect(inputs(last())).toEqual([]);
  });

  it('keeps it across a drop before it was typed, and types it once on the next connection', async () => {
    await mountWith(once(LOGIN));
    await act(async () => last().open());
    await act(async () => last().message('{"type":"replayed"}'));
    await advance(100);
    await act(async () => last().close_(1006));
    await advance(1000);
    await act(async () => last().open());
    await act(async () => last().message('{"type":"replayed"}'));
    await advance(5000);
    expect(inputs(FakeSocket.instances[0])).toEqual([]);
    expect(inputs(last())).toEqual([LOGIN]);
  });

  it('consumes and drops it when the shell has ended, so a restart does not type it later', async () => {
    const f = held();
    await mountWith(f);
    await act(async () => last().open());
    await act(async () => last().message('{"type":"exited","code":0}'));
    await act(async () => last().message('{"type":"replayed"}'));
    expect(f.consume).toHaveBeenCalled();
    await advance(10_000);
    expect(inputs(last())).toEqual([]);
    await act(async () => last().close_(1006));
    await advance(1000);
    await act(async () => last().open());
    await act(async () => last().message('{"type":"replayed"}'));
    await advance(10_000);
    expect(inputs(last())).toEqual([]);
  });

  it('drops it when the shell ends while it waits, and a restart does not get it', async () => {
    const f = held();
    await mountWith(f);
    await act(async () => last().open());
    await act(async () => last().message('{"type":"replayed"}'));
    await output();
    await advance(100);
    await act(async () => last().message('{"type":"exited","code":0}'));
    expect(f.consume).toHaveBeenCalled();
    await advance(10_000);
    expect(inputs(last())).toEqual([]);
  });

  it('leaves it for the next pane when the pane goes away while it waits (typed once there)', async () => {
    const f = held();
    await mountWith(f);
    await act(async () => last().open());
    await act(async () => last().message('{"type":"replayed"}'));
    await advance(100);
    const first = last();
    await act(async () => root.unmount());
    await advance(10_000);
    expect(inputs(first)).toEqual([]);
    expect(f.value).toBe(LOGIN);
    root = createRoot(container);
    FakeSocket.instances = [];
    await mount({ firstInput: f });
    await act(async () => last().open());
    await act(async () => last().message('{"type":"replayed"}'));
    await advance(5000);
    expect(inputs(last())).toEqual([LOGIN]);
    await advance(10_000);
    expect(inputs(last())).toEqual([LOGIN]);
  });
});

describe('TerminalView and the layout (docs/design.md §27 「タブと分割」)', () => {
  it('connects with the shell it is for', () => {
    expect(FakeSocket.instances[0].url).toContain('shell=s1');
  });

  it('reports the shell\'s title', async () => {
    const onTitle = vi.fn();
    await act(async () => root.unmount());
    root = createRoot(container);
    titleHandlers.length = 0;
    await mount({ onTitle });
    titleHandlers.forEach((h) => h('cargo test'));
    expect(onTitle).toHaveBeenCalledWith('cargo test');
  });

  it('looks at the layout after a drop and stops when the shell is gone', async () => {
    const checkShell = vi.fn().mockResolvedValue(false);
    await act(async () => root.unmount());
    root = createRoot(container);
    FakeSocket.instances = [];
    await mount({ checkShell });
    await act(async () => last().open());
    await act(async () => last().close_(1006));
    expect(checkShell).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('reconnects as before when the shell is still in the layout', async () => {
    const checkShell = vi.fn().mockResolvedValue(true);
    await act(async () => root.unmount());
    root = createRoot(container);
    FakeSocket.instances = [];
    await mount({ checkShell });
    await act(async () => last().open());
    await act(async () => last().close_(1011, 'The terminal was closed'));
    expect(checkShell).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('The terminal was closed — click to reconnect');
    await act(async () => last().close_(1006));
  });

  it('does not look at the layout when another connection took the shell over (4001)', async () => {
    const checkShell = vi.fn().mockResolvedValue(true);
    await act(async () => root.unmount());
    root = createRoot(container);
    FakeSocket.instances = [];
    await mount({ checkShell });
    await act(async () => last().open());
    await act(async () => last().close_(4001, 'replaced'));
    expect(checkShell).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Opened elsewhere');
  });

  it('waits for whenReady before the first connect, and connects once', async () => {
    let ready: () => void = () => {};
    const whenReady = () => new Promise<void>((r) => (ready = r));
    await act(async () => root.unmount());
    root = createRoot(container);
    FakeSocket.instances = [];
    await mount({ whenReady });
    expect(FakeSocket.instances).toHaveLength(0);
    await act(async () => ready());
    expect(FakeSocket.instances).toHaveLength(1);
  });
});

describe('TerminalView focus on mount (docs/design.md §27 「画面」)', () => {
  const remount = async (props: typeof viewProps) => {
    await act(async () => root.render(null));
    focusCalls.n = 0;
    await mount(props);
  };

  it('takes the keyboard when it is asked to', async () => {
    await remount({ focused: true, takeInitialFocus: () => true });
    expect(focusCalls.n).toBe(1);
  });

  it('does not steal it on a remount that was not the user\'s (a layout read again)', async () => {
    await remount({ focused: true, takeInitialFocus: () => false });
    expect(focusCalls.n).toBe(0);
  });

  it('does not ask an unfocused pane', async () => {
    const take = vi.fn(() => true);
    await remount({ focused: false, takeInitialFocus: take });
    expect(take).not.toHaveBeenCalled();
    expect(focusCalls.n).toBe(0);
  });

  it('still follows the focus when it moves to this pane later', async () => {
    await remount({ focused: false, takeInitialFocus: () => false });
    await act(async () => root.render(createElement(TerminalView, { sessionId: 7, shellId: 's1', token: 'tok', focused: true })));
    expect(focusCalls.n).toBe(1);
  });
});

describe('TerminalView after the slot was given to another session', () => {
  it('tells the panel about the 1011, and that a connection opened again', async () => {
    const onReleased = vi.fn();
    await act(async () => root.render(null));
    await mount({ onReleased });
    await act(async () => last().open());
    expect(onReleased).toHaveBeenLastCalledWith(false);
    await act(async () => last().close_(1011, 'The worktree was given to another session'));
    expect(onReleased).toHaveBeenLastCalledWith(true);
    expect(container.textContent).toContain('given to another session');
  });

  it('mounted afterwards, does not connect by itself, says why, and connects with open=1 on a click', async () => {
    await act(async () => root.render(null));
    FakeSocket.instances = [];
    await mount({ waitForClick: true });
    await act(async () => vi.advanceTimersByTime(1000));
    expect(FakeSocket.instances).toHaveLength(0);
    expect(container.textContent).toContain('The worktree was given to another session');
    await act(async () => container.querySelector('button')!.click());
    expect(FakeSocket.instances).toHaveLength(1);
    expect(last().url).toContain('open=1');
  });
});

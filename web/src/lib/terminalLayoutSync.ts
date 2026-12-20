// Sends the terminal layout to the server (`PUT /api/sessions/{id}/terminals`, docs/design.md §27
// 「タブと分割」): one request at a time, only the latest layout, and a focus-only change waits a
// moment so clicking back and forth between panes does not send a PUT per click.

import type { TerminalLayout } from '../api/types';

/** How long a `debounce` commit waits for the next one. */
export const FOCUS_PUT_DELAY_MS = 400;

/** `p`, or a resolution after `ms` if it has not settled by then. */
export function waitAtMost(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    p.then(done, done);
  });
}

/** How long a new pane waits for the PUT that adds its shell before it connects anyway. */
export const READY_WAIT_MS = 5000;

export interface LayoutSync {
  /** The layout to send. `debounce` is for changes that do not move shells (focus, active tab). */
  commit(layout: TerminalLayout, opts?: { debounce?: boolean }): void;
  /** Sends what is waiting and resolves once nothing is waiting or in flight (failures included). */
  flush(): Promise<void>;
}

export function createLayoutSync(
  put: (layout: TerminalLayout) => Promise<unknown>,
  onError: (err: unknown) => void,
  delayMs = FOCUS_PUT_DELAY_MS,
): LayoutSync {
  let latest: TerminalLayout | null = null;
  let dirty = false;
  let inflight: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function pump() {
    if (inflight !== null || !dirty || latest === null) return;
    dirty = false;
    inflight = put(latest)
      .then(
        () => undefined,
        (err: unknown) => onError(err),
      )
      .finally(() => {
        inflight = null;
        pump();
      });
  }

  return {
    commit(layout, opts) {
      latest = layout;
      dirty = true;
      clearTimeout(timer);
      if (opts?.debounce) timer = setTimeout(pump, delayMs);
      else pump();
    },
    async flush() {
      clearTimeout(timer);
      pump();
      while (inflight !== null) await inflight;
    },
  };
}

// The queue behind `confirmAction` (docs/design.md §48 「アプリ内の確認と知らせ」): a question waits here until the
// page's one `ConfirmDialog` shows it and answers. Questions asked while another is open are shown one by one.

import { useSyncExternalStore } from 'react';

import { recentClickedButton } from './focusReturn';

/** How long after a click a question still counts as that click's follow-up (an `await` between them, §48). */
const RETURN_FOCUS_WINDOW_MS = 5000;

export interface ConfirmRequest {
  id: number;
  message: string;
  /** Where the focus goes back to when it falls to `<body>` after the answer (WebKit does not focus a clicked button). */
  returnTo: HTMLElement | null;
}

interface Pending extends ConfirmRequest {
  resolve: (answer: boolean) => void;
}

let queue: Pending[] = [];
let nextId = 1;
/** How many `ConfirmDialog` hosts are mounted (normally one). */
let hosts = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Asks `message` through the page's `ConfirmDialog`. With no host mounted nobody could answer, so it is
 * `false` at once (and logged): the actions this guards are destructive, so not asking means not doing it (§48).
 */
export function askConfirm(message: string): Promise<boolean> {
  if (hosts === 0) {
    console.error('no ConfirmDialog is mounted; treating the confirmation as declined');
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const active = document.activeElement;
    const returnTo =
      active instanceof HTMLElement && active !== document.body ? active : recentClickedButton(RETURN_FOCUS_WINDOW_MS);
    queue = [...queue, { id: nextId++, message, returnTo, resolve }];
    emit();
  });
}

/** Answers the question at the front of the queue (`id` guards against a late answer to one already gone). */
export function answerConfirm(id: number, answer: boolean): void {
  const front = queue[0];
  if (front === undefined || front.id !== id) return;
  queue = queue.slice(1);
  front.resolve(answer);
  emit();
}

/** The `ConfirmDialog` host's registration. When the last host goes away, what is still waiting is declined (§48). */
export function registerConfirmHost(): () => void {
  hosts += 1;
  return () => {
    hosts -= 1;
    if (hosts > 0) return;
    declineAll();
  };
}

function declineAll(): void {
  const rest = queue;
  queue = [];
  for (const p of rest) p.resolve(false);
  emit();
}

// A hot reload replaces this module (and its queue): what is waiting would never be answered.
import.meta.hot?.dispose(declineAll);

/** The question being shown (the front of the queue), or `null`. */
export function useFrontConfirm(): ConfirmRequest | null {
  return useSyncExternalStore(subscribe, () => queue[0] ?? null, () => null);
}

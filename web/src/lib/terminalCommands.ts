// The way `App.tsx`'s window key handler (which owns the "no modal over the page" guards, like
// `Ctrl+\``) reaches the open terminal panel, which owns the layout (docs/design.md §27
// 「タブと分割」「キー」). The panel registers while it is mounted; with none registered a
// command goes nowhere.

import type { TerminalCommand } from './terminalConnection';

/** `new-tab` only: the tab's shell is typed `input` once it is connected (docs/design.md §47);
 * `sessionId` is the session the request is for, and a panel of another one does not take it. */
export interface TerminalCommandOptions {
  input: string;
  sessionId: number;
}

/** Returns `false` when it did not take the command (a request for another session's panel). */
type Handler = (command: TerminalCommand, options?: TerminalCommandOptions) => boolean | void;

let handler: Handler | null = null;

/** Registers the open panel's handler; returns the function that removes it. */
export function registerTerminalCommands(h: Handler): () => void {
  handler = h;
  return () => {
    if (handler === h) handler = null;
  };
}

/** Whether a panel took the command. */
export function runTerminalCommand(command: TerminalCommand, options?: TerminalCommandOptions): boolean {
  if (handler === null) return false;
  return (options === undefined ? handler(command) : handler(command, options)) !== false;
}

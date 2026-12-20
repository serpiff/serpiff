// Whether the PR panels (Details, Conversations, Checks) and their pop-outs are drawn by the Develop screen
// (docs/design.md §68 「区画の中身（Develop での違い）」) rather than beside a diff in the Review mode. The
// parts are the Review ones; where they lean on the diff they ask this: Develop has no diff, so no
// thread jumps, no "outside the diff" counts and no file lists.

import { createContext, useContext } from 'react';

const DevelopScopeContext = createContext(false);

/** Wraps what the Develop screen draws from the Review mode's panels. */
export const DevelopScopeProvider = DevelopScopeContext.Provider;

/** True under `DevelopScopeProvider`. */
export function useDevelopScope(): boolean {
  return useContext(DevelopScopeContext);
}

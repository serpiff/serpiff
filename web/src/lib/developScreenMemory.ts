// What the Develop screen remembers across its own mounts (docs/design.md §68 「取り直し」).

/** The pull request signature (`prTargetSignature`) each worktree had when the screen last saw it, module-wide so it
 * outlives the screen (a trip to the Review mode) and the selection (A, B, A): a worktree chosen again whose pull
 * request moved meanwhile reads its queries again. */
export const seenPrSignatures = new Map<number, string>();

/** Forgets the signatures; for tests. */
export function resetDevelopScreenMemory(): void {
  seenPrSignatures.clear();
}

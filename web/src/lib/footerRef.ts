// The footer's `base…head` (docs/design.md §38).

/** `origin/main` -> `main`. */
export function branchLabel(ref: string): string {
  return ref.startsWith('origin/') ? ref.slice('origin/'.length) : ref;
}

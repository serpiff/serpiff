/** DOM id for a file's diff section, used both to render it and to scroll to
 * it (from FileTree clicks and j/k navigation). Not a strict per-path
 * guarantee of uniqueness against pathological path collisions after
 * encoding, but good enough for M1's single-session view. */
export function fileDomId(path: string): string {
  return `file-${encodeURIComponent(path)}`;
}

/** DOM id for one declaration unit's anchor/folded row within a file's
 * diff (M2) — same purpose as `fileDomId`, one level more specific: a
 * FileTree declaration click or n/p navigation scrolls to this id rather
 * than just the file's section. `key` is a declaration's own key, unique
 * only within its file, so `path` is included the same way `fileDomId`
 * encodes it. */
export function declDomId(path: string, key: string): string {
  return `decl-${encodeURIComponent(path)}-${encodeURIComponent(key)}`;
}

/**
 * docs/design.md §2 "強制表示" (Issue #52): the file's diff is shown despite
 * `too_large` — the store (`forceShown`) has a record for it, and that record
 * was made at the current head (`head_sha`; a commit's own sha in Commits). A
 * record from another head counts as none, so a head change brings the
 * "Show diff anyway" button back.
 */
export function isForceShown(recordedHeadSha: string | undefined, currentHeadSha: string | null | undefined): boolean {
  return recordedHeadSha !== undefined && currentHeadSha != null && recordedHeadSha === currentHeadSha;
}

// The two notes `CommentEditor` shows under a draft in a file's tail block
// (`FileDiffSection.tsx`) when its line is no longer where the draft thinks:
// shared with the editor's stories so they say what the app says.

import type { T } from '../i18n';
import type { LostDraftKind } from './lostDraft';

/** `disabledHint`: the line is genuinely gone, so Submit is disabled. */
export function draftLineGoneHint(t: T): string {
  return t('diff.draft.lineGone');
}

/** `infoHint`: the line is real but not rendered right now (folded, or no `Unit` in the rendered view); Submit stays enabled. */
export function draftLineFoldedHint(renderedMode: boolean, line: number, t: T): string {
  return t(renderedMode ? 'diff.draft.notRendered' : 'diff.draft.folded', { line });
}

/** `infoHint`: a `too_large` file whose diff isn't shown (Issue #52), so the draft's line can't be seen; Submit stays enabled. */
export function draftDiffHiddenHint(t: T): string {
  return t('diff.draft.diffHidden');
}

/** `disabledHint` of a draft that has no place left (docs/design.md §16 "送り先が消えた下書き"): its thread or comment is gone from
 * the threads, or (`file`) its file is no longer in the diff. */
export function draftLostHint(kind: LostDraftKind | 'file', t: T): string {
  return t(kind === 'reply' ? 'diff.draft.replyGone' : kind === 'edit' ? 'diff.draft.editGone' : 'diff.draft.fileGone');
}

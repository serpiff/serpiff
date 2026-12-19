// The words for what the server tells about a Develop creation or removal (docs/design.md §59): it
// sends `{ code, ... }`, and the sentence is worded here, in the user's language.

import type { DevelopNote } from '../api/types';
import type { T } from '../i18n';

export function developNoteText(t: T, note: DevelopNote): string {
  switch (note.code) {
    case 'fetch_failed':
      return t('develop.note.fetchFailed', { ref: note.ref });
    case 'kept_branch':
      return t('develop.note.keptBranch', { branch: note.branch });
    case 'branch_delete_failed':
      return t('develop.note.branchDeleteFailed', { branch: note.branch, message: note.message });
    case 'clone_missing':
      return t('develop.note.cloneMissing');
    case 'not_a_worktree':
      return t('develop.note.notAWorktree', { path: note.path });
    case 'branch_diverged':
      return t('develop.note.branchDiverged', { branch: note.branch });
  }
}

// Remote access (docs/design.md §91): the outward listener's `GET /api/repos` is trimmed to what Review reads (the session
// list's groups and labels): `id`, `owner`, `name`, `created_at`, `clone_missing`, and for the Develop list (§98) `clone_branch` and `clone_session_id`, and `develop_position` (the order of the cards, §59). No path, setup script or worktree root.
// The rest of `RepoRecord` belongs to desktop-only screens (repository settings, the new-session form, Develop's creating and importing), which a phone
// does not reach (the Develop list and chat it does, §98, from the fields above); it is filled with empty values so that the one type still holds.

import type { RepoRecord } from '../api/types';

export type RemoteRepoRecord = Pick<RepoRecord, 'id' | 'develop_position' | 'owner' | 'name' | 'created_at' | 'clone_missing' | 'clone_branch' | 'clone_session_id'>;

export function fillRemoteRepo(r: RemoteRepoRecord): RepoRecord {
  return {
    ...r,
    path: '',
    worktree_root: null,
    effective_worktree_root: '',
    develop_worktree_dir: '',
    develop_worktree_dir_display: '',
    display_path: '',
    default_base_ref: 'origin/main',
    default_base_ref_source: 'fallback',
    setup_script: null,
  };
}

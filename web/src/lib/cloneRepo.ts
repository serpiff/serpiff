// Cloning a repository from a URL (docs/design.md §78, Issue #1372): the API calls of
// `NewRepositoryDialog`'s `Clone from URL`, the destination preview, and the parent folder it
// remembers. The server decides what a URL is (it answers 400 `not a github remote`); `cloneName`
// below only reads a name out of the shapes it accepts, to show where the clone will go.

import { CLONE_HEADER, apiGet, apiPost } from '../api/client';
import type { RepoRecord } from '../api/types';

/** The `localStorage` key of the parent folder last cloned into (a `serpiff-` key, so the app keeps it, §64). */
export const CLONE_PARENT_KEY = 'serpiff-clone-parent';

/** How often the dialog asks where a job is (the same beat as the other background checks, 1s). */
export const CLONE_POLL_MS = 1000;

export type CloneState = 'running' | 'succeeded' | 'failed' | 'cancelled';

/** `GET /api/repos/clone/{job}` (and the answer of `cancel`). */
export interface CloneStatus {
  state: CloneState;
  /** The last line git wrote to stderr (`""` before the first). */
  progress: string;
  /** A multi-line message when `state` is `failed`. */
  error: string | null;
  /** The registered repository when `state` is `succeeded`. */
  repo_id: number | null;
}

export function startClone(url: string, parent: string): Promise<{ job: number }> {
  return apiPost<{ job: number }>('/api/repos/clone', { url, parent }, CLONE_HEADER);
}

export function getCloneStatus(job: number): Promise<CloneStatus> {
  return apiGet<CloneStatus>(`/api/repos/clone/${job}`);
}

/** Stops the job; the server answers when it has ended (15s at most), with how it ended. */
export function cancelClone(job: number): Promise<CloneStatus> {
  return apiPost<CloneStatus>(`/api/repos/clone/${job}/cancel`);
}

const SEGMENT = /^[A-Za-z0-9._-]+$/;
const GITHUB_PREFIXES = ['https://github.com/', 'ssh://git@github.com/', 'git@github.com:'];

/**
 * The repository name of what was typed, read the way the server's `parse_clone_input` does:
 * `https://github.com/<o>/<n>(.git)`, `git@github.com:<o>/<n>(.git)`, `ssh://git@github.com/<o>/<n>(.git)` or
 * `<o>/<n>`, with at most one trailing `/` and one `.git`; `null` for anything else (`http://`, a userinfo,
 * another host). The scheme and host are case-insensitive. A rough read, not the check: the server's answer
 * is the authority.
 */
export function cloneName(input: string): string | null {
  const trimmed = input.trim();
  const lower = trimmed.toLowerCase();
  const prefix = GITHUB_PREFIXES.find((p) => lower.startsWith(p));
  if (prefix === undefined && /[:@]/.test(trimmed)) return null;
  let rest = prefix === undefined ? trimmed : trimmed.slice(prefix.length);
  if (rest.endsWith('/')) rest = rest.slice(0, -1);
  if (rest.endsWith('.git')) rest = rest.slice(0, -4);
  const slash = rest.indexOf('/');
  if (slash < 0) return null;
  const owner = rest.slice(0, slash);
  const name = rest.slice(slash + 1);
  if (name.includes('/')) return null;
  if (!SEGMENT.test(owner) || !SEGMENT.test(name) || name === '.' || name === '..' || owner === '.' || owner === '..') return null;
  return name;
}

/** The last non-blank line of a (multi-line) git error. */
export function lastLine(message: string): string {
  const lines = message.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  return lines[lines.length - 1] ?? message.trim();
}

/** `parent` and `name` as a path (`parent` without a trailing `/`). */
export function cloneDestination(parent: string, name: string): string {
  return `${parent.replace(/\/+$/, '')}/${name}`;
}

/** The parent folder cloned into last time; `''` when none is kept or `localStorage` is unreadable. */
export function loadCloneParent(): string {
  try {
    return localStorage.getItem(CLONE_PARENT_KEY) ?? '';
  } catch {
    return '';
  }
}

/** Best-effort write of the parent folder; never throws. */
export function saveCloneParent(parent: string): void {
  try {
    localStorage.setItem(CLONE_PARENT_KEY, parent);
  } catch {
    // Best-effort persistence only.
  }
}

/** The folder most registered clones are in (the first one met wins a tie); `''` for no repositories. */
export function commonCloneParent(repos: readonly Pick<RepoRecord, 'path'>[]): string {
  const counts = new Map<string, number>();
  for (const { path } of repos) {
    const i = path.replace(/\/+$/, '').lastIndexOf('/');
    if (i <= 0) continue;
    const parent = path.slice(0, i);
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const [parent, n] of counts) {
    if (n > bestCount) {
      best = parent;
      bestCount = n;
    }
  }
  return best;
}

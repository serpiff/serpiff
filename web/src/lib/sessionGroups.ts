// Groups a flat session list by repo for `SessionList` — pure and
// framework-free so it can be unit-tested without mounting the component.

import type { RepoRecord, SessionRecord } from '../api/types';

export interface RepoGroup {
  repo: RepoRecord;
  sessions: SessionRecord[];
}

/**
 * One group per repo in `repos` — including a repo with zero sessions
 * (Issue #159 stage 2 "入口 2": a just-registered repo whose form got
 * Cancelled has no session yet, but its group still has to show up
 * somewhere, or it's invisible until the first session is created under
 * it). Ordering is by recent use (Issue #343, design.md): sessions by
 * `last_opened_at` descending (ties: id descending); groups by their newest
 * session's `last_opened_at` descending, an empty repo standing in with its
 * `created_at`. Both are server-written UTC ISO-8601 strings with a fixed
 * shape (`store.rs` `NOW_SQL`: `%Y-%m-%dT%H:%M:%fZ`), so plain string
 * comparison orders them correctly. A session whose `repo_id` isn't in
 * `repos` is dropped (the repo hasn't loaded yet; the next render, once
 * `repos` catches up, will place it correctly) rather than shown under a
 * group that doesn't exist.
 */
export function groupByRepo(sessions: SessionRecord[], repos: RepoRecord[]): RepoGroup[] {
  const groups = new Map<number, RepoGroup>();
  for (const repo of repos) {
    groups.set(repo.id, { repo, sessions: [] });
  }
  for (const session of sessions) {
    const group = groups.get(session.repo_id);
    if (!group) continue; // repo not loaded yet (or an otherwise-unknown repo id); drop it
    group.sessions.push(session);
  }
  const byRecent = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
  const result = Array.from(groups.values());
  for (const g of result) {
    g.sessions.sort((a, b) => byRecent(a.last_opened_at, b.last_opened_at) || b.id - a.id);
  }
  const recency = (g: RepoGroup) => g.sessions[0]?.last_opened_at ?? g.repo.created_at;
  return result.sort(
    (a, b) => byRecent(recency(a), recency(b)) || b.repo.id - a.repo.id,
  );
}

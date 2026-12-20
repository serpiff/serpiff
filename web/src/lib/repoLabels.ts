import type { RepoRecord } from '../api/types';

/** One repository's display name (docs/design.md §1「同名のリポジトリの見分け」). */
export interface RepoLabel {
  /** `owner/name`. */
  name: string;
  /** The tail of `display_path` that tells this repo from the others of the
   * same `owner/name`; `null` when none share it. */
  suffix: string | null;
  /** The whole `display_path`, for a `title`. */
  title: string;
}

/** The plain-text form (`owner/name · tail`) for places that cannot style
 * the tail: a `<option>`, an `aria-label`, a toast. */
export function repoLabelText(label: Pick<RepoLabel, 'name' | 'suffix'>): string {
  return label.suffix === null ? label.name : `${label.name} · ${label.suffix}`;
}

/**
 * Every repo's label by id. Repos with the same `owner/name` (compared
 * ignoring case, as GitHub does) get the shortest tail of `display_path` —
 * whole `/`-separated segments counted from the end — that differs from every
 * other one's tail of the same length; a path that runs out of segments uses
 * the whole path. Paths are unique, so that always resolves.
 */
export function buildRepoLabels(repos: readonly RepoRecord[]): Map<number, RepoLabel> {
  const groups = new Map<string, RepoRecord[]>();
  for (const r of repos) {
    const key = `${r.owner}/${r.name}`.toLowerCase();
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [r]);
    else group.push(r);
  }
  const labels = new Map<number, RepoLabel>();
  for (const group of groups.values()) {
    const segments = group.map((r) => r.display_path.split('/'));
    const tail = (i: number, k: number) =>
      k >= segments[i]!.length ? group[i]!.display_path : segments[i]!.slice(-k).join('/');
    const longest = Math.max(...segments.map((s) => s.length));
    group.forEach((r, i) => {
      let suffix: string | null = null;
      if (group.length > 1) {
        suffix = r.display_path;
        for (let k = 1; k <= longest; k++) {
          const mine = tail(i, k);
          if (group.every((_, j) => j === i || tail(j, k) !== mine)) {
            suffix = mine;
            break;
          }
        }
      }
      // No path (a phone's list carries none, docs/design.md §91): nothing to tell the two apart by.
      labels.set(r.id, { name: `${r.owner}/${r.name}`, suffix: suffix === '' ? null : suffix, title: r.display_path });
    });
  }
  return labels;
}

/** `repoLabelText` for a repo by id, `owner/name` while it is not in `labels`. */
export function repoText(labels: ReadonlyMap<number, RepoLabel>, repo: Pick<RepoRecord, 'id' | 'owner' | 'name'>): string {
  const label = labels.get(repo.id);
  return label === undefined ? `${repo.owner}/${repo.name}` : repoLabelText(label);
}

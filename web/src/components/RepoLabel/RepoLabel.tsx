import type { RepoLabel as RepoLabelData } from '../../lib/repoLabels';
import styles from './RepoLabel.module.css';

/** `owner/name`, then (only for a repo sharing its name with another)
 * ` · tail` in the faint colour (docs/design.md §1「同名のリポジトリの見分け」).
 * `owner/name` alone while the repo is not in `labels` (yet). */
export function RepoLabel({
  labels,
  repo,
}: {
  labels: ReadonlyMap<number, RepoLabelData>;
  repo: { id: number; owner: string; name: string };
}) {
  const label = labels.get(repo.id);
  if (label === undefined) return <>{`${repo.owner}/${repo.name}`}</>;
  return (
    <>
      {label.name}
      {label.suffix !== null && <span className={styles.suffix}>{` · ${label.suffix}`}</span>}
    </>
  );
}

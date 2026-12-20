import { useMemo } from 'react';

import { useRepos } from '../api/queries';
import { buildRepoLabels } from './repoLabels';
import type { RepoLabel } from './repoLabels';

/** `buildRepoLabels` over the registered repos (empty until they load). */
export function useRepoLabels(): Map<number, RepoLabel> {
  const { data } = useRepos();
  return useMemo(() => buildRepoLabels(data ?? []), [data]);
}

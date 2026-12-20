// Check annotations on the session's diff (Issue #427 stage 3, docs/design.md §29 "差分の上の
// annotation"): one place that turns the cached Checks list into the annotations of the session's
// head, for the cards (`SplitDiff`), the file marks (Files, `FileHeader`), search's pinned rows
// and the Checks panel's "N outside the diff". PR sessions only.

import { useMemo } from 'react';
import { useQueries } from '@tanstack/react-query';

import {
  fileDiffQueryOptions,
  useCheckAnnotations,
  useChecksSignature,
  useFileDiff,
  useFiles,
  useSession,
} from '../api/queries';
import type { CheckAnnotation, DiffRow } from '../api/types';
import { annotationRowIndex, outsideCountsByRun } from './checks';
import { useReadOnly } from './diffSource';

const NONE: CheckAnnotation[] = [];
const NONE_BY_PATH = new Map<string, CheckAnnotation[]>();
const NO_OUTSIDE = new Map<number, number>();

type Grouped = { all: CheckAnnotation[]; byPath: Map<string, CheckAnnotation[]> };
const EMPTY_GROUPED: Grouped = { all: NONE, byPath: NONE_BY_PATH };
/** One grouping per response array, shared by every file's hook call (each would otherwise
 * rebuild the same map). */
const groupedCache = new WeakMap<CheckAnnotation[], Grouped>();

function groupByPath(annotations: CheckAnnotation[] | undefined): Grouped {
  if (!annotations || annotations.length === 0) return EMPTY_GROUPED;
  const cached = groupedCache.get(annotations);
  if (cached) return cached;
  const byPath = new Map<string, CheckAnnotation[]>();
  for (const a of annotations) {
    const list = byPath.get(a.path);
    if (list) list.push(a);
    else byPath.set(a.path, [a]);
  }
  const grouped = { all: annotations, byPath };
  groupedCache.set(annotations, grouped);
  return grouped;
}

/** The head's annotations grouped by path, in the server's order. Empty for a `local_branch`
 * session, while the list or the annotations have not loaded, when no check run has any, and when
 * the response is for another head than the session's (§29 "古い head の annotation は出さない"), and
 * in Commits (read-only, §28): the annotations are the head's lines, not a commit's. */
export function useSessionAnnotations(sessionId: number | undefined): Grouped {
  const session = useSession(sessionId);
  const readOnly = useReadOnly();
  const isPullRequest = session.data?.kind.type === 'pull_request' && !readOnly;
  const headSha = session.data?.head_sha;
  const checks = useChecksSignature(isPullRequest ? sessionId : undefined);
  const signature = checks.data ?? '';
  const query = useCheckAnnotations(sessionId, signature, isPullRequest && checks.data !== undefined);
  const data = query.data;
  const usable = isPullRequest && signature !== '' && data !== undefined && data.head_sha === headSha;
  return groupByPath(usable ? data.annotations : undefined);
}

/** The annotations of one path (not yet bound to a row — `placeAnnotations` does that). */
export function useFileAnnotations(sessionId: number, path: string): CheckAnnotation[] {
  const { byPath } = useSessionAnnotations(sessionId);
  return byPath.get(path) ?? NONE;
}

/** The annotations of `path` that bind to its diff, for the file header's mark. Fetches the
 * file's diff (the cache `useFileDiff` shares) only when the file has annotations, since the rows
 * decide; until they arrive nothing is bound. */
export function useFileBoundAnnotations(sessionId: number, path: string): CheckAnnotation[] {
  const fileAnnotations = useFileAnnotations(sessionId, path);
  const diff = useFileDiff(sessionId, path, fileAnnotations.length > 0);
  const rows = diff.data?.rows;
  return useMemo(() => {
    if (fileAnnotations.length === 0 || !rows) return NONE;
    const bound = fileAnnotations.filter((a) => annotationRowIndex(a, rows) !== null);
    return bound.length > 0 ? bound : NONE;
  }, [fileAnnotations, rows]);
}

const rowsOf = (results: { data?: { rows: DiffRow[] } }[]) => results.map((r) => r.data?.rows);

/** The rows of the `candidates` paths that are changed files (the diff caches `useFileDiff`
 * shares; a path whose rows have not arrived is not in `rowsByPath`), with the file list itself
 * (`undefined` until it arrives) and its path set. `candidates` should be a stable array. */
function useChangedPathRows(sessionId: number | undefined, candidates: readonly string[]) {
  const files = useFiles(sessionId).data;
  const filePaths = useMemo(() => new Set((files ?? []).map((f) => f.path)), [files]);
  const paths = useMemo(() => [...new Set(candidates)].filter((p) => filePaths.has(p)), [candidates, filePaths]);
  const rowList = useQueries({
    queries: paths.map((p) => fileDiffQueryOptions(sessionId ?? -1, p)),
    combine: rowsOf,
  });
  const rowsByPath = useMemo(() => {
    const map = new Map<string, readonly DiffRow[]>();
    paths.forEach((p, i) => {
      const rows = rowList[i];
      if (rows) map.set(p, rows);
    });
    return map;
  }, [paths, rowList]);
  return { files, filePaths, rowsByPath };
}

/** Session-wide, for Files and the Checks panel: the bound annotations per path and, per check
 * run, how many annotations are outside the diff. Fetches the diffs of the annotated paths that
 * are changed files (the caches `useFileDiff` shares); a path whose rows have not arrived is in
 * neither count. */
export function useAnnotationPlacement(sessionId: number | undefined): {
  boundByPath: Map<string, CheckAnnotation[]>;
  outsideByRun: Map<number, number>;
} {
  const { all, byPath } = useSessionAnnotations(sessionId);
  const annotated = useMemo(() => [...byPath.keys()], [byPath]);
  const { files, filePaths, rowsByPath } = useChangedPathRows(sessionId, annotated);
  return useMemo(() => {
    const boundByPath = new Map<string, CheckAnnotation[]>();
    for (const [path, list] of byPath) {
      const rows = rowsByPath.get(path);
      if (!rows) continue;
      const bound = list.filter((a) => annotationRowIndex(a, rows) !== null);
      if (bound.length > 0) boundByPath.set(path, bound);
    }
    // No file list yet: every path would read as "not a changed file".
    const outsideByRun = files ? outsideCountsByRun(all, filePaths, rowsByPath) : NO_OUTSIDE;
    return { boundByPath, outsideByRun };
  }, [all, byPath, files, filePaths, rowsByPath]);
}

/** The diff row each of `annotations` (any check run's, such as the detail dialog's own response)
 * binds to, by the same judgement as the cards (`annotationRowIndex` on the file's rows): the row
 * index, `null` when it binds to no line of the diff (not a changed file, or no such line), and
 * `undefined` while that is not known yet (the file list or the file's rows have not arrived). */
export function useAnnotationRowIndexes(
  sessionId: number | undefined,
  annotations: readonly CheckAnnotation[],
): (number | null | undefined)[] {
  const annotated = useMemo(() => annotations.map((a) => a.path), [annotations]);
  const { files, filePaths, rowsByPath } = useChangedPathRows(sessionId, annotated);
  return useMemo(() => {
    if (!files) return annotations.map(() => undefined);
    return annotations.map((a) => {
      if (!filePaths.has(a.path)) return null;
      const rows = rowsByPath.get(a.path);
      return rows ? annotationRowIndex(a, rows) : undefined;
    });
  }, [annotations, files, filePaths, rowsByPath]);
}

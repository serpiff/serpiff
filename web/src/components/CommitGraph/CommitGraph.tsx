import { useEffect, useMemo, useRef } from 'react';
import type { KeyboardEvent } from 'react';

import { useCommits, useSession } from '../../api/queries';
import type { CommitEntry, Sha } from '../../api/types';
import {
  GRAPH_ROW_HEIGHT,
  edgePath,
  graphColorVar,
  graphWidth,
  laneX,
  layoutCommitGraph,
  rowY,
  stubPath,
} from '../../lib/commitGraph';
import { stepCommit } from '../../lib/commitSelection';
import { useSelectedCommit } from '../../lib/useSelectedCommit';
import { useT } from '../../i18n';
import { relativeTime } from '../../lib/relativeTime';
import { useAppStore } from '../../store';
import { Badge } from '../Badge/Badge';
import styles from './CommitGraph.module.css';

interface ViewProps {
  commits: CommitEntry[];
  mergeBase: Sha;
  /** The base branch's name for the out-of-range badge (`SessionRecord.base_ref`,
   * shown the way the session form shows it: `origin/main`). */
  baseLabel: string;
  selected: Sha | null;
  onSelect: (sha: Sha) => void;
  /** The clock for the relative dates (stories pin it). */
  now?: Date;
}

const NODE_RADIUS = 4.5;
const RING_RADIUS = 7.5;

/**
 * The commits of a session as a graph (docs/design.md §28 "画面"): one SVG of
 * lanes and nodes (`lib/commitGraph.ts` lays it out) behind two-line rows —
 * subject and badge, then author, relative date and short SHA. The merge-base
 * is the last row and cannot be selected. ↑ / ↓ move the selection while the
 * list has focus; a selection that scrolls out of view is brought back
 * (`block: 'nearest'`).
 */
export function CommitGraphView({ commits, mergeBase, baseLabel, selected, onSelect, now }: ViewProps) {
  const t = useT();
  const layout = useMemo(() => layoutCommitGraph(commits, mergeBase), [commits, mergeBase]);
  const width = graphWidth(layout.laneCount);
  const rowCount = commits.length + 1;
  const height = rowCount * GRAPH_ROW_HEIGHT;
  const rowRefs = useRef(new Map<Sha, HTMLDivElement>());

  useEffect(() => {
    if (selected === null) return;
    rowRefs.current.get(selected)?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    e.preventDefault();
    const next = stepCommit(commits, selected, e.key === 'ArrowDown' ? 'older' : 'newer');
    if (next !== null && next !== selected) onSelect(next);
  }

  return (
    <div className={styles.root} role="listbox" data-commit-graph aria-label={t('common.commits')} tabIndex={0} onKeyDown={onKeyDown}>
      {commits.length === 0 && <div className={styles.status}>{t('common.noCommits')}</div>}
      <div className={styles.list} style={{ height }}>
        <svg className={styles.svg} width={width} height={height} aria-hidden>
          {layout.edges.map((edge) => (
            <path
              key={`e${edge.fromRow}-${edge.toRow}-${edge.viaLane}`}
              d={edgePath(edge)}
              className={styles.edge}
              style={{ stroke: graphColorVar(edge.color) }}
            />
          ))}
          {layout.stubs.map((stub, i) => (
            <path
              key={`s${stub.row}-${i}`}
              d={stubPath(stub)}
              className={styles.edge}
              strokeDasharray="3 3"
              style={{ stroke: graphColorVar('faint') }}
            />
          ))}
          {layout.nodes.map((node) => {
            const color = graphColorVar(node.color);
            const hollow = node.merge || node.isBase;
            const cx = laneX(node.lane);
            const cy = rowY(node.row);
            return (
              <g key={node.sha}>
                {node.sha === selected && (
                  <circle cx={cx} cy={cy} r={RING_RADIUS} className={styles.ring} style={{ stroke: color }} />
                )}
                <circle
                  cx={cx}
                  cy={cy}
                  r={NODE_RADIUS}
                  className={hollow ? styles.nodeHollow : undefined}
                  style={hollow ? { stroke: color } : { fill: color }}
                />
              </g>
            );
          })}
        </svg>
        {commits.map((commit, i) => {
          const node = layout.nodes[i]!;
          const isSelected = commit.sha === selected;
          return (
            <div
              key={commit.sha}
              ref={(el) => {
                if (el) rowRefs.current.set(commit.sha, el);
                else rowRefs.current.delete(commit.sha);
              }}
              role="option"
              aria-selected={isSelected}
              className={isSelected ? `${styles.row} ${styles.rowSelected}` : styles.row}
              style={{ height: GRAPH_ROW_HEIGHT, paddingLeft: width + 6 }}
              onClick={() => onSelect(commit.sha)}
              title={commit.subject}
            >
              <div className={styles.line1}>
                <span className={styles.subject}>{commit.subject}</span>
                {node.hasOutOfRangeParent && <Badge look="outline" tone="muted">{baseLabel}</Badge>}
              </div>
              <div className={styles.line2}>
                <span className={styles.author}>{commit.author_name}</span>
                <span aria-hidden>·</span>
                <span className={styles.date}>{relativeTime(commit.authored_at, t, now)}</span>
                <span className={styles.sha}>{commit.sha.slice(0, 7)}</span>
              </div>
            </div>
          );
        })}
        <div className={`${styles.row} ${styles.rowBase}`} style={{ height: GRAPH_ROW_HEIGHT, paddingLeft: width + 6 }}>
          <div className={styles.line1}>
            <Badge look="outline" tone="muted">{t('commits.base')}</Badge>
            <span className={styles.baseText}>{t('commits.mergeBase')}</span>
          </div>
          <div className={styles.line2}>
            <span className={styles.sha}>{mergeBase.slice(0, 7)}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

/** The Commits graph column of a session: reads the list and the chosen
 * commit, and chooses on click / arrow keys. */
export function CommitGraph({ sessionId }: { sessionId: number }) {
  const t = useT();
  const commitsQuery = useCommits(sessionId);
  const sessionQuery = useSession(sessionId);
  const selected = useSelectedCommit(sessionId, true);
  const selectCommit = useAppStore((s) => s.selectCommit);

  if (commitsQuery.isError) {
    return <div className={styles.status}>{t('common.commitsLoadFailed', { message: commitsQuery.error.message })}</div>;
  }
  if (!commitsQuery.data) {
    return <div className={styles.status}>{t('commits.loading')}</div>;
  }
  return (
    <CommitGraphView
      commits={commitsQuery.data.commits}
      mergeBase={commitsQuery.data.merge_base}
      baseLabel={sessionQuery.data?.base_ref ?? 'base'}
      selected={selected}
      onSelect={(sha) => selectCommit(sessionId, sha)}
    />
  );
}

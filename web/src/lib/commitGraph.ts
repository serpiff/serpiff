// Pure layout of the Commits graph (docs/design.md §28 "画面"): which lane
// each commit sits in, and the edges (lines) between rows. Framework-free so
// `commitGraph.test.ts` can drive it with plain commit lists;
// `components/CommitGraph/CommitGraph.tsx` only turns the result into SVG.
//
// Rows run top (newest) to bottom; the merge-base is one more row below the
// last commit. Rules (2026-10-03, from the coloured mock):
//   - a commit's first parent inherits its lane;
//   - every other parent takes the leftmost free lane (or joins the lane that
//     already waits for it);
//   - the first-parent trunk (head down to the merge-base) is `accent`, the
//     branches inside the PR rotate `peek-0` .. `peek-3`;
//   - a parent outside the range (not the merge-base) ends as a short dashed
//     stub, and the row gets a badge naming the base.

import type { CommitEntry, Sha } from '../api/types';

/** Row height in px (docs/design.md §28: 40px). */
export const GRAPH_ROW_HEIGHT = 40;
/** Distance between two lanes' centres. */
export const GRAPH_LANE_GAP = 14;
/** x of the first lane's centre. */
export const GRAPH_LANE_X0 = 14;
/** How far a curve takes to change lane (and how long a stub is, at most). */
export const GRAPH_CURVE = 20;
/** Length of a dashed stub towards an out-of-range parent. */
export const GRAPH_STUB_LENGTH = 18;

/** The tokens of `index.css` the graph draws with. */
export type GraphColor = 'accent' | 'peek-0' | 'peek-1' | 'peek-2' | 'peek-3' | 'faint';

const BRANCH_COLORS: GraphColor[] = ['peek-0', 'peek-1', 'peek-2', 'peek-3'];

/** The CSS `var(...)` for a graph colour. */
export function graphColorVar(color: GraphColor): string {
  return color === 'accent' ? 'var(--accent)' : color === 'faint' ? 'var(--text-faint)' : `var(--${color})`;
}

export interface GraphNode {
  /** Row index; the merge-base is `commits.length`. */
  row: number;
  sha: Sha;
  lane: number;
  color: GraphColor;
  /** More than one parent. */
  merge: boolean;
  /** The merge-base row (not selectable). */
  isBase: boolean;
  /** Has a parent outside the range that is not the merge-base. */
  hasOutOfRangeParent: boolean;
}

/** A line from a child (`fromRow`) to its parent (`toRow`): leaves the child's
 * lane, runs in `viaLane`, and arrives in the parent's lane. */
export interface GraphEdge {
  fromRow: number;
  toRow: number;
  fromLane: number;
  viaLane: number;
  toLane: number;
  color: GraphColor;
}

/** A short dashed line from a commit towards a parent outside the range. */
export interface GraphStub {
  row: number;
  fromLane: number;
  toLane: number;
}

export interface GraphLayout {
  nodes: GraphNode[];
  edges: GraphEdge[];
  stubs: GraphStub[];
  laneCount: number;
}

interface Lane {
  sha: Sha;
  /** Reserved by a first parent (inherits the child's lane) rather than a merge. */
  first: boolean;
  color: GraphColor;
  /** Edges waiting for this lane's commit to be placed. */
  edges: GraphEdge[];
}

export function layoutCommitGraph(commits: Pick<CommitEntry, 'sha' | 'parents'>[], mergeBase: Sha): GraphLayout {
  const rows = [...commits.map((c) => ({ sha: c.sha, parents: c.parents })), { sha: mergeBase, parents: [] as Sha[] }];
  const rowOf = new Map<Sha, number>();
  rows.forEach((r, i) => {
    if (!rowOf.has(r.sha)) rowOf.set(r.sha, i);
  });

  const lanes: (Lane | null)[] = [];
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const stubs: GraphStub[] = [];
  let laneCount = 0;
  let branchCounter = 0;

  // Lanes a dashed stub of the row being laid out passes through: free for
  // the next row, but not for another parent of this one.
  let busy = new Set<number>();
  const freeLane = (): number => {
    let i = 0;
    while ((lanes[i] ?? null) !== null || busy.has(i)) i++;
    return i;
  };
  const nextBranchColor = (): GraphColor => BRANCH_COLORS[branchCounter++ % BRANCH_COLORS.length]!;
  const touch = (lane: number) => {
    laneCount = Math.max(laneCount, lane + 1);
  };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const isBase = i === rows.length - 1;
    busy = new Set<number>();
    const waiting: number[] = [];
    lanes.forEach((l, idx) => {
      if (l !== null && l.sha === row.sha) waiting.push(idx);
    });

    let lane: number;
    let color: GraphColor;
    if (waiting.length === 0) {
      lane = freeLane();
      color = i === 0 ? 'accent' : nextBranchColor();
    } else {
      lane = waiting.find((w) => lanes[w]!.first) ?? waiting[0]!;
      color = lanes[lane]!.color;
    }
    touch(lane);
    for (const w of waiting) {
      for (const edge of lanes[w]!.edges) {
        edge.toRow = i;
        edge.toLane = lane;
        edges.push(edge);
      }
      lanes[w] = null;
    }

    let hasOutOfRangeParent = false;
    row.parents.forEach((parent, k) => {
      const inRange = rowOf.has(parent);
      if (!inRange) {
        hasOutOfRangeParent = true;
        // A first parent leaves from the node's own lane; a merge parent
        // takes the leftmost free lane (the node's own is free here only if
        // its first parent was a stub too).
        const toLane = k === 0 ? lane : lanes[lane] === null && !busy.has(lane) ? lane : freeLane();
        busy.add(toLane);
        touch(toLane);
        stubs.push({ row: i, fromLane: lane, toLane });
        return;
      }
      const edge: GraphEdge = { fromRow: i, toRow: -1, fromLane: lane, viaLane: lane, toLane: lane, color };
      if (k === 0) {
        lanes[lane] = { sha: parent, first: true, color, edges: [edge] };
        return;
      }
      const existing = lanes.findIndex((l) => l !== null && l.sha === parent);
      if (existing !== -1) {
        edge.viaLane = existing;
        edge.color = lanes[existing]!.color;
        lanes[existing]!.edges.push(edge);
        return;
      }
      // `lanes[lane]` may already be the first parent's reservation; skip it.
      const via = freeLane();
      const branchColor = nextBranchColor();
      edge.viaLane = via;
      edge.color = branchColor;
      lanes[via] = { sha: parent, first: false, color: branchColor, edges: [edge] };
      touch(via);
    });

    nodes.push({
      row: i,
      sha: row.sha,
      lane,
      color: isBase ? 'faint' : color,
      merge: row.parents.length > 1,
      isBase,
      hasOutOfRangeParent,
    });
  }

  return { nodes, edges, stubs, laneCount: Math.max(laneCount, 1) };
}

/** Centre x of a lane. */
export function laneX(lane: number): number {
  return GRAPH_LANE_X0 + lane * GRAPH_LANE_GAP;
}

/** Centre y of a row. */
export function rowY(row: number): number {
  return row * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2;
}

/** Width the graph part of a row needs for `laneCount` lanes. */
export function graphWidth(laneCount: number): number {
  return laneX(laneCount - 1) + GRAPH_LANE_X0;
}

/** SVG path of an edge: leaves the child with a curve into `viaLane`, runs
 * straight, and curves into the parent's lane just before it. */
export function edgePath(edge: GraphEdge): string {
  const y0 = rowY(edge.fromRow);
  const y1 = rowY(edge.toRow);
  const r = Math.min(GRAPH_CURVE, (y1 - y0) / 2);
  const xf = laneX(edge.fromLane);
  const xv = laneX(edge.viaLane);
  const xt = laneX(edge.toLane);
  let d = `M ${xf} ${y0}`;
  let y = y0;
  if (xv !== xf) {
    d += ` C ${xf} ${y0 + r / 2}, ${xv} ${y0 + r / 2}, ${xv} ${y0 + r}`;
    y = y0 + r;
  }
  if (xv !== xt) {
    if (y1 - r > y) d += ` L ${xv} ${y1 - r}`;
    d += ` C ${xv} ${y1 - r / 2}, ${xt} ${y1 - r / 2}, ${xt} ${y1}`;
  } else if (y1 > y) {
    d += ` L ${xt} ${y1}`;
  }
  return d;
}

/** SVG path of a dashed stub. */
export function stubPath(stub: GraphStub): string {
  const y0 = rowY(stub.row);
  const xf = laneX(stub.fromLane);
  const xt = laneX(stub.toLane);
  const end = y0 + GRAPH_STUB_LENGTH;
  if (xf === xt) return `M ${xf} ${y0} L ${xt} ${end}`;
  return `M ${xf} ${y0} C ${xf} ${y0 + GRAPH_STUB_LENGTH / 2}, ${xt} ${y0 + GRAPH_STUB_LENGTH / 2}, ${xt} ${end}`;
}

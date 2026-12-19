// The marker line the server puts first in a scheduled run's user message (docs/design.md §77), `serpiff_core::schedule::marker_line`.
// Apart from `scheduledRun.ts` so that `claudeChat.ts` can read it without a cycle.

const MARKER = /^\[serpiff scheduled run · (\d{4}-\d\d-\d\d \d\d:\d\d)\]\n/;
/** Where the server's own note starts, after the owner's prompt: the owner's prompt may hold a Markdown rule itself, so this is searched from the end. */
const NOTE_START = '\n\n---\nserpiff sent this on a schedule';

export interface ScheduledMarker {
  /** `YYYY-MM-DD HH:MM`, local. */
  due: string;
  /** The owner's prompt: between the marker line and the server's note (the whole rest when there is none). */
  prompt: string;
}

/** The marker of a user message, `null` for an owner's own message. */
export function parseScheduledMarker(text: string): ScheduledMarker | null {
  const m = MARKER.exec(text);
  if (m === null) return null;
  const rest = text.slice(m[0].length);
  const at = rest.lastIndexOf(NOTE_START);
  return { due: m[1], prompt: (at < 0 ? rest : rest.slice(0, at)).trim() };
}

/** What one worker's block of a report says (docs/design.md §80), read from the message's own text. */
export interface WorkerReport {
  name: string;
  repository: string;
  branch: string;
  path: string;
  /** The first line of what the bot asked for. */
  asked: string;
  /** How it ended, the first word of the `Ended:` line: `finished`, `exited`, `stopped`, `removed` or `interrupted` (anything else as written). */
  end: string;
  /** Why the process ended (`exited` only). */
  reason: string | null;
  /** The worker's last message, with the `> ` of every line taken off (empty when it said nothing). */
  lastMessage: string;
  /** The server cut the message short. */
  truncated: boolean;
}

/** The marker of a worker's report (docs/design.md §80): the cards, one per worker. */
export interface WorkerMarker {
  due: string;
  workers: WorkerReport[];
}

const WORKER_MARKER = /^\[serpiff worker report · (\d{4}-\d\d-\d\d \d\d:\d\d)\]\n/;
const CUT_NOTE = "(cut here; the rest is in the worker's chat in serpiff)";
const TAIL_START = '---';

/** The worker report a user message is, `null` for any other. Read by the one rule of §80 and nothing else: the server puts `> ` before every
 * line of a worker's last message, so a line that does not start with `>` is serpiff's own (a heading, a field, the `---` that starts its note,
 * which ends the reading) and a line that does is the worker's, whatever it says. The text is split on `\n` only: the server has made every
 * other line break one. */
export function parseWorkerMarker(text: string): WorkerMarker | null {
  const m = WORKER_MARKER.exec(text);
  if (m === null) return null;
  const workers: WorkerReport[] = [];
  let cur: WorkerReport | null = null;
  // Reading the quoted last message of `cur`.
  let quoting = false;
  const lines: string[] = [];
  const close = () => {
    if (cur !== null && quoting) cur.lastMessage = lines.join('\n');
    lines.length = 0;
    quoting = false;
  };
  for (const line of text.slice(m[0].length).split('\n')) {
    if (quoting && cur !== null) {
      if (line.startsWith('>')) {
        lines.push(line.startsWith('> ') ? line.slice(2) : line.slice(1));
        continue;
      }
      if (lines.length === 0 && line === '(none)') {
        quoting = false;
        continue;
      }
      if (line === CUT_NOTE) {
        cur.truncated = true;
        continue;
      }
      close();
    }
    if (line === TAIL_START) break;
    if (line.startsWith('## Worker ')) {
      cur = { name: line.slice('## Worker '.length), repository: '', branch: '', path: '', asked: '', end: '', reason: null, lastMessage: '', truncated: false };
      workers.push(cur);
      continue;
    }
    if (cur === null) continue;
    if (line === 'Last message:') quoting = true;
    else if (line.startsWith('Repository: ')) cur.repository = line.slice(12);
    else if (line.startsWith('Branch: ')) cur.branch = line.slice(8);
    else if (line.startsWith('Path: ')) cur.path = line.slice(6);
    else if (line.startsWith('Asked: ')) cur.asked = line.slice(7);
    else if (line.startsWith('Ended: ')) {
      const words = line.slice(7);
      cur.end = /^\S+/.exec(words)?.[0] ?? '';
      // `account_error` is the reason of a process an account error stopped (the server may word it in either form).
      cur.reason = /^exited \(an account error stopped it\)?\.?$/.test(words) ? 'account_error' : (/^exited \(its process ended: (.*?)\)?$/.exec(words)?.[1] ?? null);
    }
  }
  close();
  return { due: m[1], workers };
}

/** What woke a bot (docs/design.md §77 a schedule, §80 workers that stopped, §81 events on GitHub, §84 a look around). */
export type RunTrigger = 'schedule' | 'worker' | 'github' | 'look_around';

/** The kinds of event of a GitHub run (docs/design.md §81), `other` for a heading this version does not know. */
export type GithubEventKind = 'review_requested' | 'ci_failed' | 'ci_passed' | 'comment' | 'review' | 'review_comment' | 'other';

/** One event of a GitHub run, read from the message's own text. */
export interface GithubEvent {
  kind: GithubEventKind;
  /** The kind as the heading wrote it (shown as it is for an `other`). */
  heading: string;
  /** `owner/name`. */
  repo: string;
  number: number;
  title: string;
  url: string;
  /** Who wrote it, without the `(bot)` mark; `null` when the line is absent (a CI result, a review request). */
  author: string | null;
  bot: boolean;
  /** The commit a CI result is about. */
  head: string;
  /** The aggregate state of a CI result, or a review's `APPROVED` / `CHANGES_REQUESTED` / `COMMENTED` (as written). */
  state: string;
  /** The file of a comment on a line. */
  path: string;
  /** What was written, with the `> ` of every line taken off (empty when there is none). */
  body: string;
  /** The server cut the text short. */
  truncated: boolean;
}

/** The marker of a run for events on GitHub (docs/design.md §81): the cards, one per event. */
export interface GithubMarker {
  due: string;
  events: GithubEvent[];
}

const GITHUB_MARKER = /^\[serpiff github events · (\d{4}-\d\d-\d\d \d\d:\d\d)\]\n/;
const GITHUB_CUT_NOTE = '(cut here; the rest is on GitHub)';
const GITHUB_KINDS: Record<string, GithubEventKind> = {
  'Review requested': 'review_requested',
  'CI failed': 'ci_failed',
  'CI passed': 'ci_passed',
  Comment: 'comment',
  Review: 'review',
  'Review comment': 'review_comment',
};

/** The GitHub run a user message opens, `null` for any other. Read by the one rule of §81 and nothing else, as `parseWorkerMarker` reads a report: the server
 * puts `> ` before every line of what other people wrote, so a line that does not start with `>` is serpiff's own (a `## <Kind> · owner/repo#n` heading, a
 * `Title:` / `URL:` / `By:` / `Head:` / `State:` / `File:` field, `Body:`, the cut note, the `---` that starts its note and ends the reading) and a line that
 * does is what someone wrote on GitHub, whatever it says. Split on `\n` only. */
export function parseGithubMarker(text: string): GithubMarker | null {
  const m = GITHUB_MARKER.exec(text);
  if (m === null) return null;
  const events: GithubEvent[] = [];
  let cur: GithubEvent | null = null;
  let quoting = false;
  const lines: string[] = [];
  const close = () => {
    if (cur !== null && quoting) cur.body = lines.join('\n');
    lines.length = 0;
    quoting = false;
  };
  for (const line of text.slice(m[0].length).split('\n')) {
    if (quoting && cur !== null) {
      if (line.startsWith('>')) {
        lines.push(line.startsWith('> ') ? line.slice(2) : line.slice(1));
        continue;
      }
      if (line === GITHUB_CUT_NOTE) {
        cur.truncated = true;
        continue;
      }
      close();
    }
    if (line === TAIL_START) break;
    if (line.startsWith('## ')) {
      const h = /^## (.+?) · (.+)#(\d+)$/.exec(line);
      const heading = h?.[1] ?? line.slice(3);
      cur = {
        kind: GITHUB_KINDS[heading] ?? 'other',
        heading,
        repo: h?.[2] ?? '',
        number: h === null ? 0 : Number(h[3]),
        title: '',
        url: '',
        author: null,
        bot: false,
        head: '',
        state: '',
        path: '',
        body: '',
        truncated: false,
      };
      events.push(cur);
      continue;
    }
    if (cur === null) continue;
    if (line === 'Body:') quoting = true;
    else if (line.startsWith('Title: ')) cur.title = line.slice(7);
    else if (line.startsWith('URL: ')) cur.url = line.slice(5);
    else if (line.startsWith('By: ')) {
      const by = line.slice(4);
      cur.bot = by.endsWith(' (bot)');
      cur.author = cur.bot ? by.slice(0, -6) : by;
    } else if (line.startsWith('Head: ')) cur.head = line.slice(6);
    else if (line.startsWith('State: ')) cur.state = line.slice(7);
    else if (line.startsWith('File: ')) cur.path = line.slice(6);
  }
  close();
  return { due: m[1], events };
}

const LOOK_AROUND_MARKER = /^\[serpiff look around · (\d{4}-\d\d-\d\d \d\d:\d\d)\]\n/;

/** The look around a user message opens (docs/design.md §84): its time, `null` for any other message. Nothing else of the message is read: what the owner asked it to look at is in the dialog, the dismissed
 * suggestions are text the bot wrote, and the rest (after the last `\n\n---\nserpiff sent this on a look around`) is serpiff's reminder, so none of it is drawn. */
export function parseLookAroundMarker(text: string): { due: string } | null {
  const due = LOOK_AROUND_MARKER.exec(text)?.[1];
  return due === undefined ? null : { due };
}

/** The kind of run and the due time a user message opens, `null` for an owner's own message. */
export function parseRunHead(text: string): { trigger: RunTrigger; due: string } | null {
  const due = MARKER.exec(text)?.[1];
  if (due !== undefined) return { trigger: 'schedule', due };
  const worker = WORKER_MARKER.exec(text)?.[1];
  if (worker !== undefined) return { trigger: 'worker', due: worker };
  const github = GITHUB_MARKER.exec(text)?.[1];
  if (github !== undefined) return { trigger: 'github', due: github };
  const look = LOOK_AROUND_MARKER.exec(text)?.[1];
  return look === undefined ? null : { trigger: 'look_around', due: look };
}

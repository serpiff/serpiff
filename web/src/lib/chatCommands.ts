// The completion of skills and commands in the Claude chat's box (docs/design.md §73): when it opens, what it lists
// and in which order, and how a row's description is cut. Pure; `ChatComposer` draws it.

import type { SlashCommand } from './claudeChat';

/** What the box's first word is while the completion may open (§73): the text starts with `/`, and the caret is in the
 * first word (no space or line break typed before it). `query` is what follows the `/`; `end` is where the word ends. */
export function commandWord(text: string, caret: number): { query: string; end: number } | null {
  if (!text.startsWith('/')) return null;
  const end = text.search(/\s/);
  const wordEnd = end === -1 ? text.length : end;
  if (caret < 1 || caret > wordEnd) return null;
  return { query: text.slice(1, wordEnd), end: wordEnd };
}

export interface CommandMatch {
  command: SlashCommand;
  /** The alias that matched, when the name did not (shown after the name). */
  alias: string | null;
}

function byName(a: CommandMatch, b: CommandMatch): number {
  const x = a.command.name.toLowerCase();
  const y = b.command.name.toLowerCase();
  if (x !== y) return x < y ? -1 : 1;
  return a.command.name < b.command.name ? -1 : a.command.name > b.command.name ? 1 : 0;
}

/** The candidates for what follows the `/` (§73), case-insensitive: a name's prefix, then an alias's prefix, then a
 * name's part (`docx` finds `anthropic-skills:docx`); in each group by name. An empty query lists all, by name. */
export function filterCommands(list: readonly SlashCommand[], query: string): CommandMatch[] {
  const q = query.toLowerCase();
  const groups: CommandMatch[][] = [[], [], []];
  for (const command of list) {
    const name = command.name.toLowerCase();
    if (name.startsWith(q)) {
      groups[0]!.push({ command, alias: null });
      continue;
    }
    const alias = command.aliases.find((a) => a.toLowerCase().startsWith(q));
    if (alias !== undefined) groups[1]!.push({ command, alias });
    else if (name.includes(q)) groups[2]!.push({ command, alias: null });
  }
  return groups.flatMap((g) => g.sort(byName));
}

/** A description cut for a row (§73): the source mark at its end (`(user)`, `(plugin)` ...) kept apart, the first line
 * of the rest as `text` (the row cuts it with `…` when it does not fit). */
export function splitDescription(description: string): { text: string; source: string } {
  const m = /\s*(\([^()\s]*\))\s*$/.exec(description);
  const source = m === null ? '' : m[1]!;
  const rest = m === null ? description : description.slice(0, m.index);
  const first = rest.split('\n').find((l) => l.trim() !== '') ?? '';
  return { text: first.trim(), source };
}

/** The box's text after a candidate is taken: the first word becomes `/name` and a space follows it (one that is already
 * there is used); the caret goes after that space. */
export function insertCommand(text: string, wordEnd: number, name: string): { text: string; caret: number } {
  const rest = text.slice(wordEnd);
  const head = `/${name}`;
  const next = /^\s/.test(rest) ? `${head}${rest}` : `${head} ${rest}`;
  return { text: next, caret: head.length + 1 };
}

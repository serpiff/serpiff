import { describe, expect, it } from 'vitest';

import type { ChatItem } from './claudeChat';
import { groupTimeline } from './scheduledRun';
import { parseLookAroundMarker, parseRunHead } from './scheduleMarker';

// docs/design.md §84: the marker line of a look around and how its turn is grouped.
const text = '[serpiff look around · 2026-11-28 13:00]\n\nYour owner asked you to look at this:\nx\n\n---\nserpiff sent this on a look around; ...';
const fence = '```serpiff-suggestions\n[{"title":"A","ask":"x"}]\n```';

describe('the marker', () => {
  it('is read from the first line only', () => {
    expect(parseLookAroundMarker(text)).toEqual({ due: '2026-11-28 13:00' });
    expect(parseRunHead(text)).toEqual({ trigger: 'look_around', due: '2026-11-28 13:00' });
    expect(parseLookAroundMarker(`hello\n${text}`)).toBeNull();
    expect(parseLookAroundMarker('[serpiff look around · 2026-11-28 13:00]')).toBeNull();
  });
});

describe('groupTimeline', () => {
  const user: ChatItem = { kind: 'user', id: 1, text, attachments: [] };
  const assistant = (markdown: string): ChatItem => ({ kind: 'assistant', id: 2, markdown, html: '<p>x</p>' });

  it('makes a look around run, with no prompt and its cards once settled', () => {
    const [entry] = groupTimeline([user, assistant(`Hi.\n\n${fence}`)], false);
    if (entry.kind !== 'run') throw new Error('a run');
    expect(entry.trigger).toBe('look_around');
    expect(entry.marker).toEqual({ due: '2026-11-28 13:00', prompt: '' });
    expect(entry.suggestions?.cards).toEqual([{ title: 'A', why: '', ask: 'x' }]);
    expect(entry.stripped.get(2)?.markdown).toBe('Hi.');
  });

  it('has no cards while the turn goes on, but the fence is already cut from the text', () => {
    const [entry] = groupTimeline([user, assistant(`Hi.\n\n${fence}`)], true);
    if (entry.kind !== 'run') throw new Error('a run');
    expect(entry.suggestions).toBeNull();
    expect(entry.stripped.get(2)?.markdown).toBe('Hi.');
  });

  it('leaves another kind of run alone', () => {
    const sched: ChatItem = { kind: 'user', id: 1, text: '[serpiff scheduled run · 2026-11-28 13:00]\nx', attachments: [] };
    const [entry] = groupTimeline([sched, assistant(`Hi.\n\n${fence}`)], false);
    if (entry.kind !== 'run') throw new Error('a run');
    expect(entry.suggestions).toBeNull();
    expect(entry.stripped.size).toBe(0);
  });
});

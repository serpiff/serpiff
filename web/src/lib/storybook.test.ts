import { describe, expect, it } from 'vitest';

import { translator } from '../i18n';
import {
  formatElapsedSeconds,
  isStorybookPanelPathValid,
  isStoryFileInDiff,
  storyBadge,
  storyIframeUrl,
  storyOpenUrl,
  storybookAbsentReasonText,
  storybookDockJumpTarget,
  storybookEmptyMessage,
  storybookIsInProgress,
  storybookNeedsTrust,
  storybookShouldAutoBuild,
  storybookSideStatusText,
} from './storybook';
import type { StorybookSide, StorybookSideState, StoryPair } from '../api/types';

const t = translator('en');

// `isStoryFilePath` itself is tested in `lib/paths.test.ts`, where the
// function actually lives — this module no longer re-exports it (review fix
// a8; see `storybook.ts`'s own doc for why).

function side(state: StorybookSide['state']): StorybookSide {
  return { state };
}

function story(base: boolean, head: boolean): StoryPair {
  return { id: 'x--y', title: 'X', name: 'Y', base, head };
}

describe('storybookIsInProgress', () => {
  it('is false when there is no data yet', () => {
    expect(storybookIsInProgress(undefined)).toBe(false);
  });

  it('is false when both sides are settled', () => {
    expect(storybookIsInProgress({ base: side('ready'), head: side('failed') })).toBe(false);
    expect(storybookIsInProgress({ base: side('absent'), head: side('idle') })).toBe(false);
  });

  it('is true when either side is queued or building', () => {
    expect(storybookIsInProgress({ base: side('queued'), head: side('ready') })).toBe(true);
    expect(storybookIsInProgress({ base: side('ready'), head: side('building') })).toBe(true);
  });
});

describe('storyIframeUrl / storyOpenUrl', () => {
  const url = 'http://127.0.0.1:54321/abcdef0123456789/';

  it('builds the 2-up iframe src', () => {
    expect(storyIframeUrl(url, 'button--primary')).toBe(
      'http://127.0.0.1:54321/abcdef0123456789/iframe.html?id=button--primary&viewMode=story',
    );
  });

  it('builds the "Open in browser" target', () => {
    expect(storyOpenUrl(url, 'button--primary')).toBe(
      'http://127.0.0.1:54321/abcdef0123456789/index.html?path=/story/button--primary',
    );
  });

  it('percent-encodes an id with unusual characters', () => {
    expect(storyIframeUrl(url, 'a b&c')).toBe(
      'http://127.0.0.1:54321/abcdef0123456789/iframe.html?id=a%20b%26c&viewMode=story',
    );
  });
});

describe('storybookSideStatusText', () => {
  it('has distinct, non-empty text for every state', () => {
    const states: StorybookSide['state'][] = ['absent', 'idle', 'queued', 'building', 'ready', 'failed'];
    const texts = states.map((state) => storybookSideStatusText(state, t));
    expect(new Set(texts).size).toBe(states.length);
    expect(texts.every((t) => t.length > 0)).toBe(true);
  });
});

describe('formatElapsedSeconds', () => {
  it('formats plain seconds, even past a minute', () => {
    expect(formatElapsedSeconds(0, translator('en'))).toBe('0s');
    expect(formatElapsedSeconds(9, translator('en'))).toBe('9s');
    expect(formatElapsedSeconds(92, translator('en'))).toBe('92s');
    expect(formatElapsedSeconds(92, translator('ja'))).toBe('92秒');
  });
});

describe('storybookNeedsTrust (review "s7")', () => {
  it('is false once trusted, regardless of side states', () => {
    expect(storybookNeedsTrust({ trusted: true, base: side('idle'), head: side('idle') })).toBe(false);
  });

  it('is false when untrusted but both sides are absent — nothing would run anyway', () => {
    expect(storybookNeedsTrust({ trusted: false, base: side('absent'), head: side('absent') })).toBe(false);
  });

  it('is true when untrusted and at least one side has a project', () => {
    expect(storybookNeedsTrust({ trusted: false, base: side('idle'), head: side('absent') })).toBe(true);
    expect(storybookNeedsTrust({ trusted: false, base: side('absent'), head: side('idle') })).toBe(true);
    expect(storybookNeedsTrust({ trusted: false, base: side('idle'), head: side('idle') })).toBe(true);
  });
});

describe('storybookShouldAutoBuild (review "m1")', () => {
  it('is false when untrusted', () => {
    expect(storybookShouldAutoBuild({ trusted: false, base: side('idle'), head: side('idle') })).toBe(false);
  });

  it('is true when trusted and either side is idle', () => {
    expect(storybookShouldAutoBuild({ trusted: true, base: side('idle'), head: side('ready') })).toBe(true);
    expect(storybookShouldAutoBuild({ trusted: true, base: side('ready'), head: side('idle') })).toBe(true);
  });

  it('is false when trusted but neither side is idle (already queued/building/ready/failed/absent)', () => {
    expect(storybookShouldAutoBuild({ trusted: true, base: side('queued'), head: side('building') })).toBe(false);
    expect(storybookShouldAutoBuild({ trusted: true, base: side('ready'), head: side('ready') })).toBe(false);
    expect(storybookShouldAutoBuild({ trusted: true, base: side('failed'), head: side('absent') })).toBe(false);
  });
});

describe('storyBadge (review "m3")', () => {
  const states: StorybookSideState[] = ['idle', 'queued', 'building', 'ready', 'failed', 'absent'];

  it('is null when the story is on both sides, regardless of state', () => {
    for (const s of states) {
      expect(storyBadge(story(true, true), s, s)).toBeNull();
    }
  });

  it('is "added" once the base side has settled (ready or absent) without the story', () => {
    expect(storyBadge(story(false, true), 'ready', 'ready')).toBe('added');
    expect(storyBadge(story(false, true), 'absent', 'ready')).toBe('added');
  });

  it('is null (not yet known) while the base side has not settled', () => {
    for (const s of ['idle', 'queued', 'building', 'failed'] as const) {
      expect(storyBadge(story(false, true), s, 'ready')).toBeNull();
    }
  });

  it('is "removed" once the head side has settled (ready or absent) without the story', () => {
    expect(storyBadge(story(true, false), 'ready', 'ready')).toBe('removed');
    expect(storyBadge(story(true, false), 'ready', 'absent')).toBe('removed');
  });

  it('is null (not yet known) while the head side has not settled', () => {
    for (const s of ['idle', 'queued', 'building', 'failed'] as const) {
      expect(storyBadge(story(true, false), 'ready', s)).toBeNull();
    }
  });
});

describe('storybookEmptyMessage (review "m4")', () => {
  it('is the waiting message whenever a build is in progress, even if a side also failed', () => {
    expect(storybookEmptyMessage({ base: side('queued'), head: side('ready') }, t)).toBe(
      'Waiting for the build to finish…',
    );
    expect(storybookEmptyMessage({ base: side('building'), head: side('failed') }, t)).toBe(
      'Waiting for the build to finish…',
    );
  });

  it('reports a failure once nothing is still in progress', () => {
    expect(storybookEmptyMessage({ base: side('failed'), head: side('ready') }, t)).toBe(
      'The build failed — see the error above.',
    );
  });

  it('reports no project when both sides are absent', () => {
    expect(storybookEmptyMessage({ base: side('absent'), head: side('absent') }, t)).toBe(
      'No Storybook project covers this file.',
    );
  });

  it('falls back to a generic message once both sides settle with no stories', () => {
    expect(storybookEmptyMessage({ base: side('ready'), head: side('ready') }, t)).toBe('No stories found for this file.');
    expect(storybookEmptyMessage({ base: side('ready'), head: side('absent') }, t)).toBe('No stories found for this file.');
  });
});

describe('isStorybookPanelPathValid (review "e1", widened in Issue #161 stage 3)', () => {
  it('is true when the path is some file’s own stories_path (the story itself changed)', () => {
    expect(
      isStorybookPanelPathValid('a.stories.ts', [
        { stories_path: 'a.stories.ts' },
        { stories_path: undefined },
      ]),
    ).toBe(true);
  });

  it('is true when the path is a component’s PAIRED stories_path, even if not itself in the diff', () => {
    expect(isStorybookPanelPathValid('a.stories.ts', [{ stories_path: 'a.stories.ts' }])).toBe(true);
  });

  it('is false once the path drops out of every file’s stories_path (e.g. a push)', () => {
    expect(isStorybookPanelPathValid('a.stories.ts', [{ stories_path: undefined }])).toBe(false);
  });

  it('is false for an empty file list', () => {
    expect(isStorybookPanelPathValid('a.stories.ts', [])).toBe(false);
  });
});

const modified = { type: 'modified' as const };

function renamed(from: string) {
  return { type: 'renamed' as const, from, similarity: 90 };
}

describe('isStoryFileInDiff (Issue #161 stage 3)', () => {
  it('is true when the story path is itself a changed file', () => {
    expect(
      isStoryFileInDiff('a.stories.ts', [
        { path: 'a.stories.ts', kind: modified },
        { path: 'b.tsx', kind: modified },
      ]),
    ).toBe(true);
  });

  it('is false when only a PAIRED component changed, not the story itself', () => {
    expect(isStoryFileInDiff('a.stories.ts', [{ path: 'a.tsx', kind: modified }])).toBe(false);
  });

  it('is false for an empty file list', () => {
    expect(isStoryFileInDiff('a.stories.ts', [])).toBe(false);
  });

  // Review fix a4: a paired story can reach the web under its OLD name
  // while its own entry is filed under the new one; the renamed entry's
  // `kind.from` is it. Core names the new path since Issue #599, but an old
  // name still hits the rename entry when the new path is a story file.
  it('is true when the story path is the old (kind.from) path of a rename to a story file', () => {
    expect(
      isStoryFileInDiff('A.stories.tsx', [{ path: 'B.stories.tsx', kind: renamed('A.stories.tsx') }]),
    ).toBe(true);
  });

  // Issue #616: a rename to a non-story file leaves the old path as a story
  // not in the diff.
  it('is false when the story was renamed to a non-story file', () => {
    expect(
      isStoryFileInDiff('A.stories.tsx', [{ path: 'Notes.md', kind: renamed('A.stories.tsx') }]),
    ).toBe(false);
  });

  it('is false when a DIFFERENT file was renamed from an unrelated old path', () => {
    expect(
      isStoryFileInDiff('A.stories.tsx', [{ path: 'B.stories.tsx', kind: renamed('C.stories.tsx') }]),
    ).toBe(false);
  });
});

describe('storybookDockJumpTarget (Issue #161 stage 3, review fix a5)', () => {
  it('targets the story file itself when it is in the diff, even over a still-valid openedFromPath', () => {
    const files = [
      { path: 'a.stories.ts', stories_path: 'a.stories.ts', kind: modified },
      { path: 'a.tsx', stories_path: 'a.stories.ts', kind: modified },
    ];
    expect(storybookDockJumpTarget('a.stories.ts', 'a.tsx', files)).toBe('a.stories.ts');
  });

  it('falls back to openedFromPath when the story is not in the diff but openedFromPath still pairs with it', () => {
    const files = [{ path: 'a.tsx', stories_path: 'a.stories.ts', kind: modified }];
    expect(storybookDockJumpTarget('a.stories.ts', 'a.tsx', files)).toBe('a.tsx');
  });

  it('falls back to whichever file currently pairs with path when openedFromPath no longer does', () => {
    const files = [
      { path: 'a.tsx', stories_path: undefined, kind: modified },
      { path: 'b.tsx', stories_path: 'a.stories.ts', kind: modified },
    ];
    expect(storybookDockJumpTarget('a.stories.ts', 'a.tsx', files)).toBe('b.tsx');
  });

  it('falls back to path itself when nothing in files matches at all', () => {
    expect(storybookDockJumpTarget('a.stories.ts', 'a.tsx', [])).toBe('a.stories.ts');
  });

  // Review fix c1: the story's own diff entry wins even when it's filed
  // under a rename entry's old (`kind.from`) identity.
  it('targets a story rename’s NEW path when path is its OLD (kind.from) identity', () => {
    const files = [
      { path: 'B.stories.tsx', stories_path: undefined, kind: renamed('A.stories.tsx') },
      { path: 'A.tsx', stories_path: 'A.stories.tsx', kind: { type: 'deleted' as const } },
    ];
    expect(storybookDockJumpTarget('A.stories.tsx', 'A.tsx', files)).toBe('B.stories.tsx');
  });

  // Issue #616: the old name of a rename to a non-story file is a story not
  // in the diff, so the click lands on the paired component.
  it('targets the paired component when the story was renamed to a non-story file', () => {
    const files = [
      { path: 'Notes.md', stories_path: undefined, kind: renamed('A.stories.tsx') },
      { path: 'A.tsx', stories_path: 'A.stories.tsx', kind: { type: 'deleted' as const } },
    ];
    expect(storybookDockJumpTarget('A.stories.tsx', 'A.tsx', files)).toBe('A.tsx');
  });

  // Issue #599: the shape the server returns now for `A.tsx` deleted +
  // `A.stories.tsx` -> `B.stories.tsx` — both entries name the NEW path.
  it('handles the #599 shape: both entries’ stories_path is the renamed story’s new path', () => {
    const files = [
      { path: 'A.tsx', stories_path: 'B.stories.tsx', kind: { type: 'deleted' as const } },
      { path: 'B.stories.tsx', stories_path: 'B.stories.tsx', kind: renamed('A.stories.tsx') },
    ];
    expect(isStorybookPanelPathValid('B.stories.tsx', files)).toBe(true);
    expect(isStoryFileInDiff('B.stories.tsx', files)).toBe(true);
    expect(storybookDockJumpTarget('B.stories.tsx', 'A.tsx', files)).toBe('B.stories.tsx');
  });
});

describe('storybookAbsentReasonText (Issue #881)', () => {
  it('translates both known codes', () => {
    expect(storybookAbsentReasonText('no_file_at_revision', t)).toBe('the file does not exist at this revision');
    expect(storybookAbsentReasonText('no_storybook_project', t)).toBe(
      'no Storybook project (.storybook/main.*) covers this file',
    );
  });
  it('returns null for an unknown code or undefined', () => {
    expect(storybookAbsentReasonText('something_new', t)).toBeNull();
    expect(storybookAbsentReasonText(undefined, t)).toBeNull();
  });
});

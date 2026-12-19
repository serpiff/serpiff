import type { Meta, StoryObj } from '@storybook/react-vite';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { RepoSettings, ViewedPatternsMatches } from '../../api/types';
import { OTHER_REPO, REPO, SESSION_INFO } from '../../../.storybook/fixtures';
import { useAppStore } from '../../store';
import { ViewedPatternsEditDialog } from './ViewedPatternsEditDialog';

const SESSION_ID = SESSION_INFO.id;

const SAVED: RepoSettings = {
  viewed_patterns: '# tests and snapshots\n*_test.go\n*.snap\n!keep_test.go\n',
  viewed_patterns_auto: true,
  viewed_patterns_confirm: true,
  max_managed_worktrees: null,
  auto_review_sessions: false,
  auto_review_sessions_since: null,
};

const MATCHES: ViewedPatternsMatches = {
  head: SESSION_INFO.head_sha,
  patterns: SAVED.viewed_patterns,
  to_mark: Array.from({ length: 4 }, (_, i) => ({ path: `a${i}_test.go`, status: { type: 'modified' as const }, changed_since_viewed: false })),
  already_viewed: [{ path: 'b_test.go', status: { type: 'modified' as const }, auto_viewed: false }],
};

function seeds(settings: RepoSettings, matches: ViewedPatternsMatches | Error) {
  return [
    [keys.session(SESSION_ID), SESSION_INFO],
    [keys.repos(), [REPO, OTHER_REPO]],
    [keys.repoSettings(REPO.id), settings],
    [keys.viewedPatternsMatches(SESSION_ID, null), matches],
  ] as const;
}

const meta = {
  title: 'ViewedPatterns/ViewedPatternsEditDialog',
  component: ViewedPatternsEditDialog,
  parameters: { layout: 'fullscreen', queryData: seeds(SAVED, MATCHES) },
  beforeEach: () => {
    useAppStore.setState({ viewedPatternsDialog: { kind: 'edit', sessionId: SESSION_ID } });
  },
} satisfies Meta<typeof ViewedPatternsEditDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
/** The defaults for a repository that never set any: no patterns, no auto run, a confirmation. */
export const Empty: Story = {
  parameters: {
    queryData: seeds(
      { viewed_patterns: '', viewed_patterns_auto: false, viewed_patterns_confirm: true, max_managed_worktrees: null, auto_review_sessions: false, auto_review_sessions_since: null },
      { ...MATCHES, to_mark: [], already_viewed: [] },
    ),
  },
};
/** The server refused a pattern and named its line. */
export const InvalidPattern: Story = {
  parameters: {
    queryData: seeds(
      { ...SAVED, viewed_patterns: '*_test.go\n[abc\n' },
      new ApiError(400, 'unclosed character class', undefined, undefined, undefined, undefined, 'invalid_pattern', undefined, undefined, 2),
    ),
  },
};
/** A refusal that names no line shows the message alone. */
export const InvalidPatternWithoutLine: Story = {
  parameters: {
    queryData: seeds(SAVED, new ApiError(400, 'invalid pattern', undefined, undefined, undefined, undefined, 'invalid_pattern')),
  },
};

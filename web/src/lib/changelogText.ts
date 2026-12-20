// The changelogs (docs/design.md §17 「更新の後の変更点の表示」): the repository's `CHANGELOG.md`
// and `CHANGELOG-ja.md`, imported raw at build time like `legal.ts` does for `legal/*.md`. Kept
// apart from `changelog.ts` so a test can replace the texts.

import type { Lang } from '../i18n';
import changelogEn from '../../../CHANGELOG.md?raw';
import changelogJa from '../../../CHANGELOG-ja.md?raw';

export const CHANGELOG_TEXTS: Record<Lang, string> = { en: changelogEn, ja: changelogJa };

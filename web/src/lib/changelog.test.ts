// Cutting a version's section out of a changelog (docs/design.md §17 「更新の後の変更点の表示」).

import { describe, expect, it } from 'vitest';

import { CHANGELOG_TEXTS } from './changelogText';
import { changelogUrl, extractSection, extractSectionWithLinks } from './changelog';

const FILE = `# Changelog

Intro.

## [Unreleased]

- Not yet.

## [0.2.70] - 2026-11-01

### Added

- Seventy.

## [10.2.7] - 2026-11-02

- Ten.

## [0.2.7] - 2026-10-21

### Added

- First.

\`\`\`md
## not a heading
\`\`\`

### Fixed

- Second.

## [0.2.6]

- Old.

[Unreleased]: https://example.com/compare/0.2.7...HEAD
[0.2.7]: https://example.com/compare/0.2.6...0.2.7
[0.2.6]: https://example.com/releases/0.2.6
`;

describe('extractSection', () => {
  it('cuts the body between the heading and the next ## heading, trimmed', () => {
    expect(extractSection(FILE, '0.2.7')).toBe(
      '### Added\n\n- First.\n\n```md\n## not a heading\n```\n\n### Fixed\n\n- Second.',
    );
  });

  it('finds a heading with no date, and ignores the link definitions at the end', () => {
    expect(extractSection(FILE, '0.2.6')).toBe('- Old.');
  });

  it('does not pick a version that only contains the asked one', () => {
    expect(extractSection(FILE, '0.2.7')).not.toContain('Seventy');
    expect(extractSection(FILE, '0.2.7')).not.toContain('Ten');
    expect(extractSection(FILE, '2.7')).toBeNull();
    expect(extractSection(FILE, '0.2')).toBeNull();
    expect(extractSection(FILE, '0.2.70')).toBe('### Added\n\n- Seventy.');
    expect(extractSection(FILE, '10.2.7')).toBe('- Ten.');
  });

  it('treats the version as text, not a pattern', () => {
    expect(extractSection('## [0x2y7]\n\n- a\n', '0.2.7')).toBeNull();
  });

  it('is null for a missing version and for an empty section', () => {
    expect(extractSection(FILE, '9.9.9')).toBeNull();
    expect(extractSection('## [1.0.0] - 2026-01-01\n\n\n## [0.9.0]\n\n- a\n', '1.0.0')).toBeNull();
    expect(extractSection('## [1.0.0]\n\n[1.0.0]: https://example.com\n', '1.0.0')).toBeNull();
    expect(extractSection('', '1.0.0')).toBeNull();
  });

  it('is null for a section with only headings and blank lines', () => {
    expect(extractSection('## [1.0.0]\n\n### Added\n\n### Fixed\n\n## [0.9.0]\n- a\n', '1.0.0')).toBeNull();
  });

  it('ends at the end of the file when it is the last section, and reads CRLF', () => {
    expect(extractSection('## [1.0.0]\r\n\r\n- a\r\n- b\r\n', '1.0.0')).toBe('- a\n- b');
  });

  it('does not take ### as the end, nor a ~~~ fenced ## heading', () => {
    expect(extractSection('## [1.0.0]\n\n### A\n\n~~~\n## x\n~~~\n\n- z\n## [0.9.0]\n- y', '1.0.0')).toBe(
      '### A\n\n~~~\n## x\n~~~\n\n- z',
    );
  });

  it('does not look for a heading inside a code block before the section', () => {
    expect(extractSection('```\n## [1.0.0]\n- fake\n```\n', '1.0.0')).toBeNull();
  });
});

describe('extractSectionWithLinks', () => {
  it('puts the whole file\'s link definitions after the section', () => {
    const text = '## [1.0.0]\n\n- see [x][a] and [y][b]\n\n## [0.9.0]\n\n- old\n\n[a]: https://example.com/a\n[b]: https://example.com/b\n';
    expect(extractSectionWithLinks(text, '1.0.0')).toBe(
      '- see [x][a] and [y][b]\n\n[a]: https://example.com/a\n[b]: https://example.com/b',
    );
    expect(extractSectionWithLinks(text, '2.0.0')).toBeNull();
  });

  it('does not take a definition written inside a code block', () => {
    const text = '## [1.0.0]\n\n- a\n\n```\n[a]: https://example.com/fake\n```\n\n[b]: https://example.com/b\n';
    expect(extractSectionWithLinks(text, '1.0.0')).toBe('- a\n\n```\n[a]: https://example.com/fake\n```\n\n[b]: https://example.com/b');
  });
});

describe('the bundled changelogs', () => {
  it('exist for both languages, and the files are named after their language', () => {
    expect(CHANGELOG_TEXTS.en).toContain('# Changelog');
    expect(CHANGELOG_TEXTS.ja.length).toBeGreaterThan(0);
    expect(changelogUrl('ja')).toMatch(/\/CHANGELOG-ja\.md$/);
    expect(changelogUrl('en')).toMatch(/\/CHANGELOG\.md$/);
  });
});

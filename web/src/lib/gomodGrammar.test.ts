// Tokenizes real go.mod / go.work text with our own grammar
// (`grammars/gomod.json`) through the same Shiki setup as the worker (JS regex
// engine), and checks the scopes and the github-light / github-dark colors.

import { createHighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import { beforeAll, describe, expect, it } from 'vitest';

import { LANG_LOADERS } from './highlightLangLoaders';

type Highlighter = Awaited<ReturnType<typeof createHighlighterCore>>;
let highlighter: Highlighter;

beforeAll(async () => {
  highlighter = await createHighlighterCore({
    themes: [import('@shikijs/themes/github-light'), import('@shikijs/themes/github-dark')],
    langs: [LANG_LOADERS.gomod()],
    engine: createJavaScriptRegexEngine(),
  });
});

interface Tok {
  text: string;
  scope: string;
  light: string | undefined;
  dark: string | undefined;
}

/** Non-blank tokens of `src`, each with its innermost scope (after the
 * `source.gomod` root) and the colors both themes give it. */
function tokenize(src: string): Tok[][] {
  const light = highlighter.codeToTokens(src, { lang: 'gomod', theme: 'github-light', includeExplanation: true });
  const dark = highlighter.codeToTokens(src, { lang: 'gomod', theme: 'github-dark' });
  return light.tokens.map((line, i) =>
    line
      .filter((t) => t.content.trim() !== '')
      .map((t, j) => {
        const scopes = t.explanation?.[0].scopes ?? [];
        const darkTok = dark.tokens[i].filter((d) => d.content.trim() !== '')[j];
        return {
          text: t.content.trim(),
          scope: scopes[scopes.length - 1]?.scopeName ?? '',
          light: t.color,
          dark: darkTok.color,
        };
      }),
  );
}

/** Scopes of every raw segment of a one-line `src`. Uncolored punctuation merges with its
 * neighbours in `tokenize`, which only reports the first scope of a merged token. */
function rawScopes(src: string): string[] {
  return highlighter
    .codeToTokens(src, { lang: 'gomod', theme: 'github-light', includeExplanation: true })
    .tokens[0].flatMap((t) => t.explanation ?? [])
    .flatMap((e) => e.scopes.map((sc) => sc.scopeName));
}

function find(line: Tok[], text: string): Tok {
  const tok = line.find((t) => t.text === text);
  if (!tok) throw new Error(`no token ${text} in ${JSON.stringify(line)}`);
  return tok;
}

const GOMOD = `module example.com/m // the module

go 1.21

toolchain go1.22.3

godebug default=go1.21

require (
\tgithub.com/a/b v1.2.3
\tgolang.org/x/c v0.0.0-20230101120000-abcdef123456 // indirect
\texample.com/d v2.0.0+incompatible
)

require "example.com/q" v1.0.0

replace example.com/old => ../local
replace github.com/a/b v1.2.3 => github.com/fork/b v1.2.4

exclude example.com/bad v1.0.1

retract [v1.0.0, v1.1.0]
retract v1.2.0 // oops

tool golang.org/x/tools/cmd/stringer
`;

describe('gomod grammar', () => {
  it('colors the directives as keywords', () => {
    const lines = tokenize(GOMOD);
    const kw = (n: number, text: string) => {
      const t = find(lines[n], text);
      expect(t.scope).toBe('keyword.control.directive.gomod');
      expect(t.light).toBe('#D73A49');
      expect(t.dark).toBe('#F97583');
    };
    kw(0, 'module');
    kw(2, 'go');
    kw(4, 'toolchain');
    kw(6, 'godebug');
    kw(8, 'require');
    kw(14, 'require');
    kw(16, 'replace');
    kw(19, 'exclude');
    kw(21, 'retract');
    kw(24, 'tool');
  });

  it('colors comments, including // indirect', () => {
    const lines = tokenize(GOMOD);
    expect(find(lines[0], '// the module').scope).toBe('comment.line.double-slash.gomod');
    expect(find(lines[0], '// the module').light).toBe('#6A737D');
    expect(find(lines[10], '// indirect').scope).toBe('comment.line.double-slash.gomod');
    expect(find(lines[22], '// oops').scope).toBe('comment.line.double-slash.gomod');
  });

  it('colors module paths as strings, in and out of a block', () => {
    const lines = tokenize(GOMOD);
    for (const [n, p] of [
      [0, 'example.com/m'],
      [9, 'github.com/a/b'],
      [10, 'golang.org/x/c'],
      [16, 'example.com/old'],
      [16, '../local'],
      [19, 'example.com/bad'],
      [24, 'golang.org/x/tools/cmd/stringer'],
    ] as const) {
      const t = find(lines[n], p);
      expect(t.scope, p).toBe('string.unquoted.path.gomod');
      expect(t.light, p).toBe('#032F62');
    }
    expect(find(lines[14], '"example.com/q"').scope).toBe('string.quoted.double.gomod');
  });

  it('colors versions, including pseudo-versions, +incompatible and the go / toolchain versions', () => {
    const lines = tokenize(GOMOD);
    for (const [n, v] of [
      [2, '1.21'],
      [4, 'go1.22.3'],
      [9, 'v1.2.3'],
      [10, 'v0.0.0-20230101120000-abcdef123456'],
      [11, 'v2.0.0+incompatible'],
      [19, 'v1.0.1'],
      [21, 'v1.0.0'],
      [21, 'v1.1.0'],
      [22, 'v1.2.0'],
    ] as const) {
      const t = find(lines[n], v);
      expect(t.scope, v).toBe('constant.numeric.version.gomod');
      expect(t.light, v).toBe('#005CC5');
      expect(t.dark, v).toBe('#79B8FF');
    }
  });

  it('colors => and the retract range brackets', () => {
    const lines = tokenize(GOMOD);
    for (const n of [16, 17]) {
      const t = find(lines[n], '=>');
      expect(t.scope).toBe('keyword.operator.replace.gomod');
      expect(t.light).toBe('#D73A49');
      expect(t.dark).toBe('#F97583');
    }
    expect(find(lines[17], 'v1.2.3').scope).toBe('constant.numeric.version.gomod');
    expect(find(lines[17], 'v1.2.4').scope).toBe('constant.numeric.version.gomod');
    expect(lines.length).toBeGreaterThan(21);
    const retract = rawScopes('retract [v1.0.0, v1.1.0]');
    expect(retract.filter((s) => s === 'punctuation.definition.range.gomod')).toHaveLength(2);
    expect(retract).toContain('punctuation.separator.comma.gomod');
  });

  it('closes a block at its `)`, so the next directive is a keyword again', () => {
    const lines = tokenize(GOMOD);
    expect(find(lines[12], ')').scope).toBe('punctuation.section.block.end.gomod');
    expect(find(lines[14], 'require').scope).toBe('keyword.control.directive.gomod');
  });

  it('does not treat words in a block as directives', () => {
    const lines = tokenize('tool (\n\tgo\n\texample.com/x\n)\n');
    expect(find(lines[1], 'go').scope).toBe('string.unquoted.path.gomod');
  });

  it('tokenizes a go.work with a use block', () => {
    const lines = tokenize('go 1.22\n\nuse (\n\t./a\n\t./b // second\n)\n\nreplace x.com/y => ./y\n');
    expect(find(lines[0], 'go').scope).toBe('keyword.control.directive.gomod');
    expect(find(lines[0], '1.22').scope).toBe('constant.numeric.version.gomod');
    expect(find(lines[2], 'use').scope).toBe('keyword.control.directive.gomod');
    expect(find(lines[3], './a').scope).toBe('string.unquoted.path.gomod');
    expect(find(lines[4], '// second').scope).toBe('comment.line.double-slash.gomod');
    expect(find(lines[7], '=>').scope).toBe('keyword.operator.replace.gomod');
  });

  const KW = 'keyword.control.directive.gomod';
  const COMMENT = 'comment.line.double-slash.gomod';
  const PATH = 'string.unquoted.path.gomod';
  const VERSION = 'constant.numeric.version.gomod';

  it('does not leave a block at a `)` inside a comment', () => {
    const lines = tokenize('require (\n\ta.com/b v1.0.0 // indirect; see (issue)\n\tc.com/d v1.0.0\n)\nreplace x => y\n');
    expect(find(lines[1], '// indirect; see (issue)').scope).toBe(COMMENT);
    expect(find(lines[2], 'c.com/d').scope).toBe(PATH);
    expect(find(lines[4], 'replace').scope).toBe(KW);
  });

  it('takes a comment on the opening line of a block', () => {
    const lines = tokenize('require ( // x\n\ta.com/b v1.0.0\n)\n');
    expect(find(lines[0], '// x').scope).toBe(COMMENT);
    expect(find(lines[1], 'a.com/b').scope).toBe(PATH);
  });

  it('does not open a block at a `(` in a comment', () => {
    const lines = tokenize('require x.com/y v1.0.0 // (\nreplace a => b\n');
    expect(find(lines[0], '// (').scope).toBe(COMMENT);
    expect(find(lines[1], 'replace').scope).toBe(KW);
  });

  it('handles the block form of godebug, replace, exclude and ignore', () => {
    const src = [
      'godebug (',
      '\tdefault=go1.21',
      ')',
      'replace (',
      '\ta.com/b => ../b',
      ')',
      'exclude (',
      '\ta.com/c v1.0.0',
      ')',
      'ignore (',
      '\t./vendor',
      ')',
      '',
    ].join('\n');
    const lines = tokenize(src);
    for (const n of [0, 3, 6, 9]) expect(lines[n][0].scope).toBe(KW);
    // A godebug `key=value` is not a version: it is colored as a path (string).
    expect(find(lines[1], 'default').scope).toBe(PATH);
    expect(find(lines[1], 'go1.21').scope).toBe(PATH);
    expect(find(lines[4], '=>').scope).toBe('keyword.operator.replace.gomod');
    expect(find(lines[7], 'v1.0.0').scope).toBe(VERSION);
    expect(find(lines[10], './vendor').scope).toBe(PATH);
    for (const n of [2, 5, 8, 11]) expect(lines[n][0].scope).toBe('punctuation.section.block.end.gomod');
  });

  it('handles a retract block with an interval', () => {
    const lines = tokenize('retract ( v1.0.0 // reason\n\t[v1.1.0, v1.2.0]\n)\nmodule a.com/m\n');
    expect(find(lines[0], 'retract').scope).toBe(KW);
    expect(find(lines[0], 'v1.0.0').scope).toBe(VERSION);
    expect(find(lines[0], '// reason').scope).toBe(COMMENT);
    expect(find(lines[1], 'v1.1.0').scope).toBe(VERSION);
    expect(find(lines[1], 'v1.2.0').scope).toBe(VERSION);
    // Uncolored punctuation tokens merge with their neighbours, so read the scopes of the raw segments.
    const scopes = rawScopes('\t[v1.1.0, v1.2.0]');
    expect(scopes).toContain('punctuation.definition.range.gomod');
    expect(scopes).toContain('punctuation.separator.comma.gomod');
    expect(find(lines[3], 'module').scope).toBe(KW);
  });

  it('colors toolchain default, go 1.21rc1 and pre-release versions', () => {
    const lines = tokenize('toolchain default\ngo 1.21rc1\nrequire a.com/b v1.0.0-pre.1\n');
    expect(find(lines[0], 'default').scope).toBe(VERSION);
    expect(find(lines[1], '1.21rc1').scope).toBe(VERSION);
    expect(find(lines[2], 'v1.0.0-pre.1').scope).toBe(VERSION);
  });

  it('colors a quoted or raw module path', () => {
    const lines = tokenize('module "a.com/m"\nmodule `a.com/n`\n');
    expect(find(lines[0], '"a.com/m"').scope).toBe('string.quoted.double.gomod');
    expect(find(lines[1], '`a.com/n`').scope).toBe('string.quoted.other.gomod');
  });
});

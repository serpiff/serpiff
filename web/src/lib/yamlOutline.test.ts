import { describe, expect, it } from 'vitest';
import { formatPath, yamlOutline, yamlRowPaths } from './yamlOutline';

/** Outline of a YAML snippet, each line formatted. */
function paths(src: string): string[] {
  return yamlOutline(src.split('\n')).map(formatPath);
}

describe('yamlOutline', () => {
  it('finds the container in a Deployment, without the line own key', () => {
    const p = paths(
      [
        'apiVersion: apps/v1', // 0
        'kind: Deployment', // 1
        'spec:', // 2
        '  template:', // 3
        '    spec:', // 4
        '      containers:', // 5
        '        - name: app', // 6
        '          image: nginx', // 7
        '          ports:', // 8
        '            - containerPort: 80', // 9
        '        - name: sidecar', // 10
        '          image: busybox', // 11
      ].join('\n'),
    );
    expect(p[0]).toBe('');
    expect(p[2]).toBe('');
    expect(p[3]).toBe('spec');
    expect(p[5]).toBe('spec.template.spec');
    expect(p[6]).toBe('spec.template.spec.containers[0]');
    expect(p[7]).toBe('spec.template.spec.containers[0]');
    expect(p[9]).toBe('spec.template.spec.containers[0].ports[0]');
    expect(p[10]).toBe('spec.template.spec.containers[1]');
    expect(p[11]).toBe('spec.template.spec.containers[1]');
  });

  it('handles a sequence at the same indent as its key', () => {
    const p = paths(['containers:', '- name: a', '  image: x', '- name: b', '  image: y', 'other: 1'].join('\n'));
    expect(p).toEqual(['', 'containers[0]', 'containers[0]', 'containers[1]', 'containers[1]', '']);
  });

  it('handles nested sequences', () => {
    const p = paths(['m:', '  - - a', '    - b', '  - - c'].join('\n'));
    expect(p).toEqual(['', 'm[0][0]', 'm[0][1]', 'm[1][0]']);
  });

  it('puts block scalar lines under their key, and restores afterwards', () => {
    const p = paths(['a:', '  script: |', '    echo 1', '', '    echo 2', '  next: 1', 'b: 2'].join('\n'));
    expect(p).toEqual(['', 'a', 'a.script', 'a.script', 'a.script', 'a', '']);
  });

  it('puts `- |` content under the item', () => {
    const p = paths(['steps:', '  - |', '    echo 1', '    echo 2', '  - run: x', '  - |-', '    z'].join('\n'));
    expect(p).toEqual(['', 'steps[0]', 'steps[0]', 'steps[0]', 'steps[1]', 'steps[2]', 'steps[2]']);
  });

  it('follows multi-line flow collections under a key', () => {
    const p = paths(['a:', '  m: {', '    x: 1,', '    y: [1,', '      2],', '  }', '  n: 2', 'b: 1'].join('\n'));
    expect(p).toEqual(['', 'a', 'a.m', 'a.m', 'a.m', 'a.m', 'a', '']);
  });

  it('follows multi-line flow collections as a sequence item without popping the parent', () => {
    const p = paths(['l:', '  - [', '    1,', '    2', '  ]', '  - x', '  - {', '    a: 1', '  }', '  - y', 'z: 1'].join('\n'));
    expect(p).toEqual(['', 'l[0]', 'l[0]', 'l[0]', 'l[0]', 'l[1]', 'l[2]', 'l[2]', 'l[2]', 'l[3]', '']);
  });

  it('continues multi-line scalars under the key', () => {
    const p = paths(['a:', '  text: first', '    second', '    third', '  "q": "x', '    y"', '  b: 1'].join('\n'));
    expect(p).toEqual(['', 'a', 'a.text', 'a.text', 'a', 'a.q', 'a']);
  });

  it('resets on --- and ...', () => {
    const p = paths(['a:', '  b: 1', '---', 'c:', '  d: 1', '...', 'e:', '  f: 1'].join('\n'));
    expect(p).toEqual(['', 'a', '', '', 'c', '', '', 'e']);
  });

  it('ignores anchors and tags on values', () => {
    const p = paths(['a: &x', '  b: 1', 'c: !!map', '  d: 1', 'e: &y !t', '  f: 1', 'g: &z |', '  text'].join('\n'));
    expect(p).toEqual(['', 'a', '', 'c', '', 'e', '', 'g']);
  });

  it('reads quoted keys', () => {
    const p = paths(["'it''s':", '  "a.b":', '    c: 1'].join('\n'));
    expect(p).toEqual(['', '["it\'s"]', '["it\'s"]["a.b"]']);
  });

  it('skips Helm / Jinja template lines', () => {
    const p = paths(
      [
        'metadata:',
        '  labels:',
        '    {{- include "x.labels" . | nindent 4 }}',
        '    {{- if .Values.a }}',
        '    app: x',
        '    {{- end }}',
        '  name: y',
        '{% if z %}',
        'k: 1',
      ].join('\n'),
    );
    expect(p).toEqual(['', 'metadata', 'metadata.labels', 'metadata.labels', 'metadata.labels', 'metadata.labels', 'metadata', 'metadata', '']);
  });

  it('keeps the path through comments and blank lines', () => {
    const p = paths(['a:', '  # note', '', '  b: 1 # trailing', '  # tail', 'c: 1'].join('\n'));
    expect(p).toEqual(['', 'a', 'a', 'a', 'a', '']);
  });

  it('does not treat # in a value as the start of a block scalar or flow', () => {
    const p = paths(['a: x # [', 'b: 1'].join('\n'));
    expect(p).toEqual(['', '']);
  });
});

describe('yamlOutline robustness', () => {
  it('enters flow only when the value starts with [ or {', () => {
    expect(paths(['a:', '  k: x [y', '  m: 1', '---', 'n:', '  o: 1'].join('\n'))).toEqual(['', 'a', 'a', '', '', 'n']);
    expect(paths(['l:', '  - foo {bar', '  - x', 'z: 1'].join('\n'))).toEqual(['', 'l[0]', 'l[1]', '']);
  });

  it('does not open a quote at an apostrophe inside a word', () => {
    expect(paths(['a:', "  args: [don't, x]", '  b: 1'].join('\n'))).toEqual(['', 'a', 'a']);
    expect(paths(['a:', "  m: {msg: it's}", '  b: 1'].join('\n'))).toEqual(['', 'a', 'a']);
    expect(paths(['a:', "  m: {msg: 'it''s',", '    x: 1}', '  b: 1'].join('\n'))).toEqual(['', 'a', 'a.m', 'a']);
  });

  it('resets scalar, flow and inline state at ---', () => {
    expect(paths(['a: x', '---', '  b: 1', '  c:', '    d: 1'].join('\n'))).toEqual(['', '', '', '', 'c']);
    expect(paths(['a: |', '  x', '---', 'b:', '  c: 1'].join('\n'))).toEqual(['', 'a', '', '', 'b']);
    expect(paths(['a: {', '  x: 1', '---', 'b:', '  c: 1'].join('\n'))).toEqual(['', 'a', '', '', 'b']);
  });

  it('unescapes double-quoted keys', () => {
    const p = yamlOutline(['"a\\"b":', '  c: 1', '"x\\\\y":', '  d: 1']);
    expect(p[1]).toEqual(['a"b']);
    expect(formatPath(p[1])).toBe('["a\\"b"]');
    expect(p[3]).toEqual(['x\\y']);
  });

  it('reads anchors and tags on sequence items', () => {
    expect(paths(['steps:', '  - &x run: |', '        echo', '  - &a |', '    text', '  - !!binary |', '    zz', '  - q'].join('\n'))).toEqual([
      '',
      'steps[0]',
      'steps[0].run',
      'steps[1]',
      'steps[1]',
      'steps[2]',
      'steps[2]',
      'steps[3]',
    ]);
  });

  it('keeps the mapping column of an item with props at the &', () => {
    expect(paths(['steps:', '  - &x run: |', '      a: 1', '      - b', '    other: 2'].join('\n'))).toEqual([
      '',
      'steps[0]',
      'steps[0].run',
      'steps[0].run',
      'steps[0]',
    ]);
    expect(paths(['k:', '  - &a !t key: |', '     - c', '    z: 1'].join('\n'))).toEqual(['', 'k[0]', 'k[0].key', 'k[0]']);
  });

  it('reads escaped quotes inside flow strings', () => {
    expect(paths(["k: ['it''s [x']", 'm: 1'].join('\n'))).toEqual(['', '']);
    expect(paths(['k: [', '  "a\\"]",', '  b]', 'm: 1'].join('\n'))).toEqual(['', 'k', 'k', '']);
  });

  it('ends a `- |` scalar relative to the dash', () => {
    expect(paths(['l:', '  - |', '   x', '    y', '  - z'].join('\n'))).toEqual(['', 'l[0]', 'l[0]', 'l[0]', 'l[1]']);
    expect(paths(['l:', '  -   |', '    x', '  - z'].join('\n'))).toEqual(['', 'l[0]', 'l[0]', 'l[1]']);
  });

  it('reads CRLF lines', () => {
    expect(paths('a:\r\n  b: |\r\n    x\r\n  c: 1\r')).toEqual(['', 'a', 'a.b', 'a']);
  });

  it('is linear on long whitespace runs', () => {
    const t0 = performance.now();
    yamlOutline(['a' + ' '.repeat(50000) + 'b', 'k' + ' '.repeat(50000)]);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it('does not throw on degenerate input', () => {
    for (const l of [[], ['-'], ['- - -'], [':'], ['[', ']'], ['a: {', '}', '}']]) {
      expect(() => yamlOutline(l)).not.toThrow();
    }
  });
});

describe('multi-line scalar continuation (#904)', () => {
  it('keeps a blank line inside a plain scalar on the key', () => {
    expect(paths('a:\n  t: first line\n    second line\n\n    third line')).toEqual(['', 'a', 'a.t', 'a.t', 'a.t']);
  });

  it('treats a blank line after the value as the parent', () => {
    expect(paths('a:\n  t: first\n    second\n\n  u: 1')).toEqual(['', 'a', 'a.t', 'a', 'a']);
    expect(paths('a:\n  t: first\n\n\n\n  u: 1')).toEqual(['', 'a', 'a', 'a', 'a', 'a']);
    expect(paths('a:\n  t: first\n    second\n\n\n\n    third')).toEqual([
      '',
      'a',
      'a.t',
      'a.t',
      'a.t',
      'a.t',
      'a.t',
    ]);
  });

  it('treats a blank line before a deeper comment as the parent', () => {
    expect(paths('a:\n  t: first\n    second\n\n    # c\n  u: 1')).toEqual(['', 'a', 'a.t', 'a', 'a', 'a']);
  });

  it('keeps a # line in a plain scalar as a comment on the parent', () => {
    expect(paths('a:\n  t: first\n    # c\n  u: 1')).toEqual(['', 'a', 'a', 'a']);
  });

  it('continues a plain scalar over a deeper {{ line, not a same-indent one', () => {
    expect(paths('a:\n  t: first\n    {{ x }}\n    more\n  {{ y }}\n  u: 1')).toEqual([
      '',
      'a',
      'a.t',
      'a.t',
      'a',
      'a',
    ]);
  });

  it('keeps a double-quoted string open over comment-like lines', () => {
    expect(paths('a:\n  t: "first\n    # not a comment"\n  u: 1')).toEqual(['', 'a', 'a.t', 'a']);
    expect(paths('a:\n  t: "first\n\n    {{ x }}\n    {% y %}\n    end"\n  u: 1')).toEqual([
      '',
      'a',
      'a.t',
      'a.t',
      'a.t',
      'a.t',
      'a',
    ]);
  });

  it('keeps a quoted string open at the same, shallower and column 0 indent', () => {
    expect(paths('a:\n  t: "first\n  same\nzero\n # x\n  end"\n  u: 1\n  v: 2')).toEqual([
      '',
      'a',
      'a.t',
      'a.t',
      'a.t',
      'a.t',
      'a',
      'a',
    ]);
  });

  it('returns to normal after the closing line', () => {
    expect(paths('a:\n  t: "x\n  y" # c\n\n  u: 1')).toEqual(['', 'a', 'a.t', 'a', 'a']);
  });

  it('does not open on a string closed on its line', () => {
    expect(paths('a:\n  t: "a" # c\n  u: 1')).toEqual(['', 'a', 'a']);
    expect(paths("a:\n  t: 'a'\n\n  u: 1")).toEqual(['', 'a', 'a', 'a']);
  });

  it('reads escaped quotes in single quotes', () => {
    expect(paths("a:\n  t: 'it''s\n\n  # x\n  {{ y }} z'\n  u: 1")).toEqual(['', 'a', 'a.t', 'a.t', 'a.t', 'a']);
    // `''` at the end is an escape, not the close.
    expect(paths("a:\n  t: 'it''\n  next'\n  u: 1")).toEqual(['', 'a', 'a.t', 'a']);
  });

  it('reads escaped quotes in double quotes', () => {
    expect(paths('a:\n  t: "say \\"hi\n  # x"\n  u: 1')).toEqual(['', 'a', 'a.t', 'a']);
    // `\\"` is an escaped backslash then the close.
    expect(paths('a:\n  t: "say \\\\"\n  u: 1')).toEqual(['', 'a', 'a']);
  });

  it('still resets on --- inside a quoted string', () => {
    expect(paths('a:\n  t: "first\n---\nb: 1')).toEqual(['', 'a', '', '']);
  });

  it('reads a quote after an anchor or tag', () => {
    expect(paths('a:\n  t: &x "first\n  # c"\n  u: 1')).toEqual(['', 'a', 'a.t', 'a']);
    expect(paths('a:\n  t: !!str &x "first\n# c"\n  u: 1')).toEqual(['', 'a', 'a.t', 'a']);
  });

  it('keeps a # inside the first quoted line from hiding the open quote', () => {
    expect(paths('a:\n  t: "first # x\n  more"\n  u: 1')).toEqual(['', 'a', 'a.t', 'a']);
  });

  it('keeps a quoted value after a dash open', () => {
    expect(paths('a:\n  - t: "first\n  # c\n  - x"\n  - u')).toEqual(['', 'a[0]', 'a[0].t', 'a[0].t', 'a[1]']);
  });

  it('treats a trailing backslash in a double-quoted string as an escape', () => {
    expect(paths('a:\n  t: "abc\\\n"\n  u: 1')).toEqual(['', 'a', 'a.t', 'a']);
  });

  it('keeps key-like lines in an unclosed quote to the end of the file', () => {
    expect(paths('a:\n  t: "x\n  k: y\n- z')).toEqual(['', 'a', 'a.t', 'a.t']);
  });

  it('treats a trailing blank line after a plain scalar as the parent', () => {
    expect(paths('a:\n  t: first\n    second\n')).toEqual(['', 'a', 'a.t', 'a']);
  });

  it('continues a plain scalar over a deeper {% line', () => {
    expect(paths('a:\n  t: first\n    {% if x %}\n    more\n  u: 1')).toEqual(['', 'a', 'a.t', 'a.t', 'a']);
  });

  it('keeps a quoted sequence item open, not reading its lines as keys', () => {
    expect(paths("a:\n  - \"x\n    b: 'c\n    d\"\n  - e\nz:\n  y: 1")).toEqual([
      '',
      'a[0]',
      'a[0]',
      'a[0]',
      'a[1]',
      '',
      'z',
    ]);
  });

  it('keeps a quoted value on the line after its key open', () => {
    expect(paths('a:\n  t:\n    "x\n  k: y"\n  u: 1')).toEqual(['', 'a', 'a.t', 'a.t', 'a']);
  });

  it('keeps a quoted explicit key open', () => {
    expect(paths("? \"k\n  b: 'c\"\n: v\nz:\n  y: 1")).toEqual(['', '', '', '', 'z']);
  });

  it('does not open a quote on a plain scalar continuation line', () => {
    expect(paths('a:\n  - abc\n    "def\n  - e\nz:\n  y: 1')).toEqual(['', 'a[0]', 'a[0]', 'a[1]', '', 'z']);
    expect(paths('a:\n  t:\n    foo\n    "bar\n  u:\n    v: 1\nz:\n  y: 1')).toEqual([
      '',
      'a',
      'a.t',
      'a.t',
      'a',
      'a.u',
      '',
      'z',
    ]);
  });

  it('keeps a quoted explicit value open', () => {
    expect(paths("? a\n: \"v\n  b: 'c\n  d\"\nz:\n  y: 1")).toEqual(['', '', '', '', '', 'z']);
  });

  it('opens a quote on the value after a bare ?, :, - or - &x', () => {
    expect(paths("?\n  \"k\n  b: 'c\"\n: v\nz:\n  y: 1")).toEqual(['', '', '', '', '', 'z']);
    expect(paths("? a\n:\n  \"v\n  b: 'c\"\nz:\n  y: 1")).toEqual(['', '', '', '', '', 'z']);
    const seq = ['', 'a[0]', 'a[0]', 'a[0]', 'a[1]', '', 'z'];
    expect(paths("a:\n  -\n    \"x\n    b: 'c\"\n  - e\nz:\n  y: 1")).toEqual(seq);
    expect(paths("a:\n  - &x\n    \"x\n    b: 'c\"\n  - e\nz:\n  y: 1")).toEqual(seq);
    expect(paths("a: &x\n  \"x\n  b: 'c\"\nz: 1")).toEqual(['', 'a', 'a', '']);
  });

  it('opens a quote on the first line of a document', () => {
    expect(paths("\"x\nb: 'c\"\n")).toEqual(['', '', '']);
    expect(paths("---\n\"x\nb: 'c\"\n")).toEqual(['', '', '', '']);
    expect(paths("# c\n\"x\nb: 'c\"\n")).toEqual(['', '', '', '']);
  });

  it('reads the rest of a --- line as the first line of the value', () => {
    expect(paths("--- \"x\n  b: 'c\n  d\"\n---\nz:\n  y: 1")).toEqual(['', '', '', '', '', 'z']);
    expect(paths("--- &a !!str \"x\n  b: c\"\nz:\n  y: 1")).toEqual(['', '', '', 'z']);
    expect(paths('--- [a,\n  b: c]\n---\nz:\n  y: 1')).toEqual(['', '', '', '', 'z']);
    expect(paths('--- |\n  b: c\n\n  d: e\n---\nz:\n  y: 1')).toEqual(['', '', '', '', '', '', 'z']);
    expect(paths('--- # c\nz:\n  y: 1')).toEqual(['', '', 'z']);
  });

  it('continues a plain sequence item scalar on deeper lines', () => {
    expect(paths('a:\n  - abc\n    - "x\n  - e\nz:\n  y: 1')).toEqual(['', 'a[0]', 'a[0]', 'a[1]', '', 'z']);
    expect(paths('a:\n  - abc\n\n    def\n  - e')).toEqual(['', 'a[0]', 'a[0]', 'a[0]', 'a[1]']);
  });

  it('follows quotes across the lines of a flow collection', () => {
    expect(paths('a:\n  t: ["a\n  # x", b]\n  u: 1')).toEqual(['', 'a', 'a.t', 'a']);
  });

  it('does not open a quote inside a plain scalar in a flow', () => {
    expect(paths('a: [b,\n  c \'d, e]\nf:\n  g: 1')).toEqual(['', 'a', '', 'f']);
    expect(paths("a: [b c 'd]\nf:\n  g: 1")).toEqual(['', '', 'f']);
    expect(paths("a: {k: x 'y}\nf:\n  g: 1")).toEqual(['', '', 'f']);
    expect(paths("a: [b,c 'd]\nf:\n  g: 1")).toEqual(['', '', 'f']);
    expect(paths("a: [b,\n  c\n  'd]\nf:\n  g: 1")).toEqual(['', 'a', 'a', '', 'f']);
    expect(paths("- [a 'b]: v\n  c:\n    e: 1")).toEqual(['[0]', '[0]', '[0].c']);
  });

  it('reads marks and tags outside a plain scalar in a flow', () => {
    const cases = [
      'k:\n  x: {"a" :\'v]\', y: 1,\n  w: 1}\n  v: 1',
      "k:\n  x: {[a]:'v}', y: 1,\n  w: 1}\n  v: 1",
      "k:\n  x: [!<tag:yaml.org,2002:str> 'a]', y,\n  w: 1]\n  v: 1",
      "k:\n  x: [?'y]', z,\n  w: 1]\n  v: 1",
      'k:\n  x: [a,#b ]\n  w: 1]\n  v: 1',
      'k:\n  x: ["a"#b ]\n  , w: 1]\n  v: 1',
    ];
    for (const src of cases) {
      expect(paths(src)[2], src).toBe('k.x');
    }
  });

  it('still opens quotes where a flow token starts', () => {
    const flows = [
      "[b,\n 'c d', e]",
      "[&x 'c d]', e]",
      "[!t 'c d]', e]",
      '{"k":\'v]\'}',
      "[? 'k]' : v]",
      "[x: 'v]']",
      "[it's, b]",
      "[b #c 'd\n , e]",
      "{k: v, 'q]': 1}",
      "{? 'k}'}",
      "[b,\n\n 'c]', e]",
      "[ 'x' , 'y]' ]",
    ];
    for (const flow of flows) {
      expect(paths(`a: ${flow}\nf:\n  g: 1`).slice(-2), flow).toEqual(['', 'f']);
    }
    expect(paths('spec:\n  args:\n    - {{ join "," .tags | quote }}\n  image: x\n  ports:\n    - 1')).toEqual([
      '',
      'spec',
      'spec.args[0]',
      'spec',
      'spec',
      'spec.ports[0]',
    ]);
  });

  it('counts flow depth before cutting the comment', () => {
    expect(paths('a:\n  t: ["a # x", b]\n  u: 1')).toEqual(['', 'a', 'a']);
  });

  it('does not continue a sequence item that is a mapping', () => {
    expect(paths('- ? a\n  : b\n  c:\n    d: 1')).toEqual(['[0]', '[0]', '[0]', '[0].c']);
    expect(paths('- ? k\n  : \n    y:\n      z: 1')).toEqual(['[0]', '[0]', '[0]', '[0].y']);
    expect(paths('- [a, b]: v\n  c:\n    e: 1')).toEqual(['[0]', '[0]', '[0].c']);
    expect(paths('- [ "a #", b ]: v\n  c:\n    e: 1')).toEqual(['[0]', '[0]', '[0].c']);
    expect(paths('- &k a\n- *k : v\n  c:\n    e: 1')).toEqual(['[0]', '[1]', '[1]', '[1].c']);
    expect(paths('- a#b: 1\n  c:\n    e: 1')).toEqual(['[0]', '[0]', '[0].c']);
  });

  it('continues a sequence item with an anchor, and a --- block scalar header with a comment', () => {
    expect(paths('a:\n  - &a x\n    def\n  - e')).toEqual(['', 'a[0]', 'a[0]', 'a[1]']);
    expect(paths("--- >- # c\n  a: ' b\n---\nz:\n  y: 1")).toEqual(['', '', '', '', 'z']);
  });

  it('follows a quote across the lines of a flow after ---', () => {
    expect(paths('--- [a, "b\n  ]: \'"]\n---\nz:\n  y: 1')).toEqual(['', '', '', '', 'z']);
    expect(paths("--- 'it''s\n  b: c'\n---\nz:\n  y: 1")).toEqual(['', '', '', '', 'z']);
  });
});

describe('plain scalar continuation after --- and on the line after a value owner (#913)', () => {
  it('follows a plain scalar after --- up to the next ---', () => {
    expect(paths('--- abc\n- "x\nnext line\n---\nz:\n  y: 1')).toEqual(['', '', '', '', '', 'z']);
  });

  it('follows a plain scalar on the line after key:', () => {
    expect(paths('key:\n  abc\n  - "x\nz:\n  y: 1')).toEqual(['', 'key', 'key', '', 'z']);
  });

  it('follows a plain scalar at the start of a document', () => {
    expect(paths('abc\n- "x\nnext')).toEqual(['', '', '']);
  });

  it('uses the column of the - for a plain scalar on the line after it', () => {
    expect(paths('a:\n  -\n    abc\n    - "x\n  - d')).toEqual(['', 'a[0]', 'a[0]', 'a[0]', 'a[1]']);
  });

  it('keeps the owner through an anchor on the key line', () => {
    expect(paths('k: &a\n  abc\n  - "x\nz: 1')).toEqual(['', 'k', 'k', '']);
  });

  it('follows a plain scalar on the line after an explicit ?', () => {
    expect(paths('?\n  abc\n  - "x\n: v')).toEqual(['', '', '', '']);
  });

  it('keeps the owner through an anchor-only line', () => {
    expect(paths('key:\n  &a\n  abc\n  - "x\nz: 1')).toEqual(['', 'key', 'key', 'key', '']);
  });

  it('ends the continuation at a line not deeper than the owner', () => {
    expect(paths('key:\n  abc\n  more\nother:\n  x: 1')).toEqual(['', 'key', 'key', '', 'other']);
  });

  it('continues over a blank line only if the next non-blank line continues (else it gets the stack path)', () => {
    expect(paths('key:\n  abc\n\n  more\nother: 1')).toEqual(['', 'key', 'key', 'key', '']);
    expect(paths('key:\n  abc\n\nother:\n  x: 1')).toEqual(['', 'key', 'key', '', 'other']);
  });

  it('does not take an anchor / tag alone on a line for a plain scalar', () => {
    expect(paths('key:\n  &a\n  sub: 1\n  sub2:\n    x: 1')).toEqual(['', 'key', 'key', 'key', 'key.sub2']);
    expect(paths('&a\nkey:\n  x: 1')).toEqual(['', '', 'key']);
    expect(paths('key:\n  !!map\n  sub2:\n    x: 1')).toEqual(['', 'key', 'key', 'key.sub2']);
    expect(paths('key:\n  &a # c\n  sub2:\n    x: 1')).toEqual(['', 'key', 'key', 'key.sub2']);
  });

  it('does not take - &a / - !If alone for a plain item', () => {
    expect(
      paths('Tags:\n  - !If\n    - Cond\n    - Key: a\n      Value:\n        Ref: b'),
    ).toEqual(['', 'Tags[0]', 'Tags[0][0]', 'Tags[0][1]', 'Tags[0][1]', 'Tags[0][1].Value']);
    expect(paths('list:\n  - &a\n    k:\n      x: 1')).toEqual(['', 'list[0]', 'list[0]', 'list[0].k']);
  });

  it('keeps following a plain scalar after - &a', () => {
    expect(paths('key:\n  - &a\n    abc\n    - "x\n  - d')).toEqual(['', 'key[0]', 'key[0]', 'key[0]', 'key[1]']);
  });

  it('does not continue a closed quoted / flow item on deeper lines', () => {
    expect(paths('a:\n  - [a, b]\n  - c: 1\n    d:\n      e: 1')).toEqual(['', 'a[0]', 'a[1]', 'a[1]', 'a[1].d']);
  });

  it('follows a plain scalar on the line after :', () => {
    expect(paths('? k\n:\n  abc\n  - "x\nz:\n  y: 1')).toEqual(['', '', '', '', '', 'z']);
  });

  it('ends a --- plain scalar at ...', () => {
    expect(paths('--- abc\n...\n---\nz:\n  y: 1')).toEqual(['', '', '', '', 'z']);
  });

  it('follows a plain scalar on the line after a bare ---, over a blank line', () => {
    expect(paths('---\nabc\n\n- "x\n---\nz:\n  y: 1')).toEqual(['', '', '', '', '', '', 'z']);
  });

  it('continues a plain scalar over a deeper {{ line', () => {
    expect(paths('key:\n  {{- if .x }}\n  abc\n  - "x\n  {{- end }}\nz:\n  y: 1')).toEqual([
      '',
      'key',
      'key',
      'key',
      'key',
      '',
      'z',
    ]);
  });

  it('skips ERB lines like Helm / Jinja ones', () => {
    expect(paths('production:\n  <% if x %>\n  primary:\n    database: x')).toEqual([
      '',
      'production',
      'production',
      'production.primary',
    ]);
    expect(paths('<% x %>\nkey:\n  a: 1')).toEqual(['', '', 'key']);
  });
});

describe('formatPath', () => {
  it('joins keys with dots and writes indexes in brackets', () => {
    expect(formatPath(['spec', 'containers', 0, 'image'])).toBe('spec.containers[0].image');
    expect(formatPath([])).toBe('');
    expect(formatPath([0, 'a'])).toBe('[0].a');
  });

  it('brackets keys that would be ambiguous', () => {
    expect(formatPath(['metadata', 'labels', 'app.kubernetes.io/name'])).toBe('metadata.labels["app.kubernetes.io/name"]');
    expect(formatPath(['a.b', 'c'])).toBe('["a.b"].c');
    expect(formatPath(['a', ''])).toBe('a[""]');
    expect(formatPath(['a b'])).toBe('["a b"]');
    expect(formatPath(['x[1]'])).toBe('["x[1]"]');
    expect(formatPath(['say "hi"', "it's"])).toBe('["say \\"hi\\""]["it\'s"]');
    expect(formatPath(['a\\b.c'])).toBe('["a\\\\b.c"]');
  });
});

describe('yamlRowPaths', () => {
  const ln = (number: number, text: string) => ({ number, text });
  it('uses the head side, and the base side for a row with no head line', () => {
    const rows = [
      { left: ln(1, 'a:'), right: ln(1, 'a:') },
      { left: ln(2, '  old: 1'), right: null },
      { left: null, right: ln(2, '  new: 1') },
      { left: ln(3, 'b:'), right: ln(3, 'b:') },
      { left: ln(4, '  c: 1'), right: ln(4, '  c: 1') },
    ];
    const path = yamlRowPaths(rows);
    expect(path(0)).toBe('');
    expect(path(1)).toBe('a');
    expect(path(2)).toBe('a');
    expect(path(4)).toBe('b');
    expect(path(5)).toBe('');
  });

  it('uses the base path when the row has no head line, even if head differs', () => {
    // The head moved `k` under `a.y`; the deleted row's own path is the base's `a.x`.
    const rows = [
      { left: ln(1, 'a:'), right: ln(1, 'a:') },
      { left: ln(2, '  x:'), right: null },
      { left: ln(3, '    old: 1'), right: null },
      { left: null, right: ln(2, '  y:') },
      { left: null, right: ln(3, '    new: 1') },
    ];
    const path = yamlRowPaths(rows);
    expect(path(2)).toBe('a.x');
    expect(path(4)).toBe('a.y');
  });

  it('computes the head path from head lines only', () => {
    // Base has an extra parent line in between that the head no longer has.
    const rows = [
      { left: ln(1, 'a:'), right: ln(1, 'a:') },
      { left: ln(2, '  x:'), right: null },
      { left: ln(3, '    k: 1'), right: ln(2, '  k: 1') },
    ];
    const path = yamlRowPaths(rows);
    expect(path(2)).toBe('a');
  });
});

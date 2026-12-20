import { describe, expect, it } from 'vitest';

import type { DeclEntry, DeclRef, FileEntry } from '../api/types';
import {
  anchorRow,
  buildDeclNavUnits,
  cardLandingNeedsStrip,
  chainLinkViewed,
  declContains,
  declLabel,
  isFolded,
  liveDeclState,
  nextDecl,
  peekLabel,
  prevDecl,
  sinceViewedUnitsIn,
  unitAtRow,
  willViewingFlipFileViewed,
} from './decls';

function decl(overrides: Partial<DeclEntry> = {}): DeclEntry {
  return {
    key: 'k',
    kind: 'func',
    name: 'Foo',
    status: 'modified',
    segments: [],
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    name_span: null,
    ...overrides,
  };
}

describe('anchorRow', () => {
  it('returns the very first row of the first segment, blank or not', () => {
    const entry = decl({ segments: [{ start: 0, end: 3 }] });
    expect(anchorRow(entry)).toBe(0);
  });

  it('uses the first segment when there are several', () => {
    const entry = decl({ segments: [{ start: 2, end: 4 }, { start: 0, end: 2 }] });
    expect(anchorRow(entry)).toBe(2);
  });

  it('returns null for a unit with no segments at all', () => {
    expect(anchorRow(decl({ segments: [] }))).toBeNull();
  });
});

describe('isFolded', () => {
  it('a fresh override (against matches the current server collapsed) wins, in either direction', () => {
    expect(isFolded({ collapsed: false }, { folded: true, against: false })).toBe(true);
    expect(isFolded({ collapsed: true }, { folded: false, against: true })).toBe(false);
  });

  it('falls back to the server collapsed flag when there is no override', () => {
    expect(isFolded({ collapsed: true }, undefined)).toBe(true);
    expect(isFolded({ collapsed: false }, undefined)).toBe(false);
  });

  it('ignores a STALE override — one taken against a `collapsed` the server has since moved away from', () => {
    // The override says "expanded", taken back when the server's own
    // `collapsed` was `false` — but the server is now `true` (e.g. a later
    // Viewed toggle re-paired `collapsed` with `viewed`, bypassing this
    // override map entirely). The override no longer applies; the server's
    // current value shows through instead.
    expect(isFolded({ collapsed: true }, { folded: false, against: false })).toBe(true);
    expect(isFolded({ collapsed: false }, { folded: true, against: true })).toBe(false);
  });

  it('does NOT fold an unchanged unit by default anymore (it lives in the hunk gap instead)', () => {
    // Dropped per docs/design.md §7, "unchanged の宣言は hunk gap に乗せ
    // る" — `isFolded` no longer looks at `status` at all.
    expect(isFolded({ collapsed: false }, undefined)).toBe(false);
  });
});

describe('unitAtRow', () => {
  const a = decl({ key: 'a', segments: [{ start: 0, end: 3 }] });
  const b = decl({ key: 'b', segments: [{ start: 3, end: 6 }] });
  const entries = [a, b];

  it('finds the unit whose segment contains the row', () => {
    expect(unitAtRow(entries, 0)).toBe(a);
    expect(unitAtRow(entries, 2)).toBe(a);
    expect(unitAtRow(entries, 3)).toBe(b);
    expect(unitAtRow(entries, 5)).toBe(b);
  });

  it('returns null for a row outside every segment', () => {
    expect(unitAtRow(entries, 6)).toBeNull();
    expect(unitAtRow([], 0)).toBeNull();
  });

  it('finds a unit across multiple non-contiguous segments', () => {
    const c = decl({ key: 'c', segments: [{ start: 10, end: 12 }, { start: 20, end: 22 }] });
    expect(unitAtRow([c], 21)).toBe(c);
  });
});

// #149 e3 / #250: the rule is decided by ROW index (the line model), so Split and
// Unified judge the same row — Unified's `-` and `+` lines of a modified row share one
// row index, and the strip's own `unitAtRow` is row-based too.
describe('cardLandingNeedsStrip', () => {
  const unit = decl({ key: 'u', segments: [{ start: 4, end: 9 }] });
  const decls = [unit];

  it('lowers for the unit anchor row itself (the card hangs below it)', () => {
    expect(cardLandingNeedsStrip(decls, anchorRow(unit))).toBe(true);
  });

  it('lowers for a row in the middle of the declaration', () => {
    expect(cardLandingNeedsStrip(decls, 7)).toBe(true);
  });

  it('does not lower when no declaration covers the row or there are no decls', () => {
    expect(cardLandingNeedsStrip(decls, 20)).toBe(false);
    expect(cardLandingNeedsStrip(null, 7)).toBe(false);
    expect(cardLandingNeedsStrip([], 7)).toBe(false);
  });

  it('does not lower when there is no origin row', () => {
    expect(cardLandingNeedsStrip(decls, null)).toBe(false);
  });
});

function file(path: string, decls: FileEntry['decls']): FileEntry {
  return {
    path,
    kind: { type: 'modified' },
    added: 1,
    removed: 1,
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    generated: false,
    viewed_pattern: false,
    auto_viewed: false,
    too_large: false,
    decls,
  };
}

describe('buildDeclNavUnits', () => {
  it('lists the file itself, then one unit per CHANGED declaration, skipping unchanged ones', () => {
    const files = [
      file('a.go', [
        { key: 'a1', kind: 'func', name: 'A1', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: false },
        { key: 'a2', kind: 'func', name: 'A2', status: 'unchanged', viewed: true, changed_since_viewed: false, since_viewed: false },
      ]),
      file('b.go', [
        { key: 'b1', kind: 'func', name: 'B1', status: 'added', viewed: false, changed_since_viewed: false, since_viewed: false },
      ]),
    ];
    expect(buildDeclNavUnits(files)).toEqual([
      { path: 'a.go', key: null },
      { path: 'a.go', key: 'a1' },
      { path: 'b.go', key: null },
      { path: 'b.go', key: 'b1' },
    ]);
  });

  it('n from the last declaration of a file stops at the NEXT FILE before its declarations', () => {
    const units = [
      { path: 'a.go', key: null },
      { path: 'a.go', key: 'a1' },
      { path: 'b.go', key: null },
      { path: 'b.go', key: 'b1' },
    ];
    expect(nextDecl(units, { path: 'a.go', key: 'a1' })).toEqual({ path: 'b.go', key: null });
    expect(nextDecl(units, { path: 'b.go', key: null })).toEqual({ path: 'b.go', key: 'b1' });
    expect(prevDecl(units, { path: 'b.go', key: 'b1' })).toEqual({ path: 'b.go', key: null });
    expect(prevDecl(units, { path: 'b.go', key: null })).toEqual({ path: 'a.go', key: 'a1' });
  });

  it('treats a file with no declarations as a single unit', () => {
    expect(buildDeclNavUnits([file('a.txt', null), file('b.txt', undefined)])).toEqual([
      { path: 'a.txt', key: null },
      { path: 'b.txt', key: null },
    ]);
  });

  it('treats a file with an empty decls array as a single unit too', () => {
    expect(buildDeclNavUnits([file('empty.go', [])])).toEqual([{ path: 'empty.go', key: null }]);
  });

  it('treats a file whose declarations are all unchanged as a single whole-file unit', () => {
    const files = [
      file('a.go', [
        { key: 'a1', kind: 'func', name: 'A1', status: 'unchanged', viewed: false, changed_since_viewed: false, since_viewed: false },
        { key: 'a2', kind: 'func', name: 'A2', status: 'unchanged', viewed: true, changed_since_viewed: false, since_viewed: false },
      ]),
    ];
    expect(buildDeclNavUnits(files)).toEqual([{ path: 'a.go', key: null }]);
  });

  it('with hideViewed off (default), ignores viewed/changed_since_viewed entirely', () => {
    const files = [
      file('a.go', [
        { key: 'a1', kind: 'func', name: 'A1', status: 'modified', viewed: true, changed_since_viewed: false, since_viewed: false },
      ]),
    ];
    expect(buildDeclNavUnits(files)).toEqual([
      { path: 'a.go', key: null },
      { path: 'a.go', key: 'a1' },
    ]);
  });

  it('with hideViewed on, drops a viewed-and-unchanged-since declaration but keeps its file stop', () => {
    const files = [
      file('a.go', [
        { key: 'a1', kind: 'func', name: 'A1', status: 'modified', viewed: true, changed_since_viewed: false, since_viewed: false },
        { key: 'a2', kind: 'func', name: 'A2', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: false },
      ]),
    ];
    expect(buildDeclNavUnits(files, true)).toEqual([
      { path: 'a.go', key: null },
      { path: 'a.go', key: 'a2' },
    ]);
  });

  it('with hideViewed on, keeps a viewed-but-changed_since_viewed declaration', () => {
    const files = [
      file('a.go', [
        { key: 'a1', kind: 'func', name: 'A1', status: 'modified', viewed: true, changed_since_viewed: true, since_viewed: false },
      ]),
    ];
    expect(buildDeclNavUnits(files, true)).toEqual([
      { path: 'a.go', key: null },
      { path: 'a.go', key: 'a1' },
    ]);
  });

  it('with hideViewed on, drops a fully viewed file — no stop for it at all', () => {
    const files = [
      { ...file('a.go', null), viewed: true, changed_since_viewed: false },
      file('b.go', null),
    ];
    expect(buildDeclNavUnits(files, true)).toEqual([{ path: 'b.go', key: null }]);
  });

  it('with hideViewed on, keeps a viewed file that changed since being viewed', () => {
    const files = [{ ...file('a.go', null), viewed: true, changed_since_viewed: true }];
    expect(buildDeclNavUnits(files, true)).toEqual([{ path: 'a.go', key: null }]);
  });
});

// Issue #113 s2 (docs/design.md §6 "キー `s`"): `App.tsx`'s `KeyboardNav`
// feeds this straight into `store.ts`'s `decideAllSinceViewedVsBase`/
// `setAllSinceViewedVsBase`.
describe('sinceViewedUnitsIn', () => {
  it('collects every since_viewed declaration across every file', () => {
    const files = [
      file('a.go', [
        { key: 'a1', kind: 'func', name: 'A1', status: 'modified', viewed: false, changed_since_viewed: true, since_viewed: true },
        { key: 'a2', kind: 'func', name: 'A2', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: false },
      ]),
      file('b.go', [
        { key: 'b1', kind: 'func', name: 'B1', status: 'modified', viewed: false, changed_since_viewed: true, since_viewed: true },
      ]),
    ];
    expect(sinceViewedUnitsIn(files)).toEqual([
      { path: 'a.go', key: 'a1' },
      { path: 'b.go', key: 'b1' },
    ]);
  });

  it('returns an empty list when nothing is since_viewed', () => {
    const files = [
      file('a.go', [
        { key: 'a1', kind: 'func', name: 'A1', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: false },
      ]),
    ];
    expect(sinceViewedUnitsIn(files)).toEqual([]);
  });

  it('counts a file without declaration units flagged since_viewed as one unit with key ""  (Issue #1510)', () => {
    const files = [
      { ...file('c.yaml', null), since_viewed: true },
      { ...file('d.yaml', null), since_viewed: false },
      file('a.go', [
        { key: 'a1', kind: 'func', name: 'A1', status: 'modified', viewed: false, changed_since_viewed: true, since_viewed: true },
      ]),
    ];
    expect(sinceViewedUnitsIn(files)).toEqual([
      { path: 'c.yaml', key: '' },
      { path: 'a.go', key: 'a1' },
    ]);
  });

  it('treats a file with no decls at all as having none', () => {
    expect(sinceViewedUnitsIn([file('a.txt', null), file('b.txt', undefined)])).toEqual([]);
  });

  it('ignores hideViewed entirely — every since_viewed unit counts, regardless of scroll/mount position', () => {
    // Unlike `buildDeclNavUnits`, this takes no `hideViewed` parameter at
    // all — a viewed-and-hidden file's own still-`since_viewed` unit (an
    // edge case in practice, since `since_viewed` implies
    // `changed_since_viewed`, which `hideViewed` never hides) still counts.
    const files = [
      {
        ...file('a.go', [
          { key: 'a1', kind: 'func', name: 'A1', status: 'modified', viewed: false, changed_since_viewed: true, since_viewed: true },
        ]),
        viewed: false,
      },
    ];
    expect(sinceViewedUnitsIn(files)).toEqual([{ path: 'a.go', key: 'a1' }]);
  });
});

describe('nextDecl / prevDecl', () => {
  const units = [
    { path: 'a.go', key: 'a1' },
    { path: 'a.go', key: 'a2' },
    { path: 'b.txt', key: null },
  ];

  it('nextDecl starts at the first unit when nothing is selected', () => {
    expect(nextDecl(units, null)).toEqual(units[0]);
  });

  it('nextDecl advances by one, clamped at the end', () => {
    expect(nextDecl(units, units[0])).toEqual(units[1]);
    expect(nextDecl(units, units[2])).toEqual(units[2]);
  });

  it('prevDecl starts at the first unit when nothing is selected', () => {
    expect(prevDecl(units, null)).toEqual(units[0]);
  });

  it('prevDecl goes back by one, clamped at the start', () => {
    expect(prevDecl(units, units[2])).toEqual(units[1]);
    expect(prevDecl(units, units[0])).toEqual(units[0]);
  });

  it('returns null for an empty unit list', () => {
    expect(nextDecl([], null)).toBeNull();
    expect(prevDecl([], null)).toBeNull();
  });

  it('a current unit not found in the list at all falls back to the very start', () => {
    expect(nextDecl(units, { path: 'gone.go', key: null })).toEqual(units[0]);
    expect(prevDecl(units, { path: 'gone.go', key: null })).toEqual(units[0]);
  });

  it('nextDecl treats a keyless current whose file HAS declarations as "the position of that file", not a failed lookup', () => {
    // `{ path: 'a.go', key: null }` never exact-matches anything (only a
    // file with NO declarations gets a `key: null` entry) — this is the
    // ordinary state right after a plain file-level selection (j/k, or a
    // FileTree file click) on a file that DOES have declarations.
    // Falling through to "index -1 -> start of the whole list" would jump
    // back to `units[0]` regardless of which file was selected; instead
    // this must land on THAT file's own first declaration.
    expect(nextDecl(units, { path: 'a.go', key: null })).toEqual({ path: 'a.go', key: 'a1' });
  });

  it('prevDecl from a keyless current goes to the last declaration of the PREVIOUS file', () => {
    expect(prevDecl(units, { path: 'b.txt', key: null })).toEqual({ path: 'a.go', key: 'a2' });
  });

  it('prevDecl from a keyless current on the first file clamps to that file’s own first unit', () => {
    expect(prevDecl(units, { path: 'a.go', key: null })).toEqual({ path: 'a.go', key: 'a1' });
  });
});

describe('declLabel', () => {
  it('shows a Go method as a method expression when it has a receiver (Issue #1036)', () => {
    expect(declLabel({ kind: 'method', name: 'Server.Handle', key: 'method:Server.Handle', receiver: '*Server' })).toBe('func (*Server).Handle');
    expect(declLabel({ kind: 'method', name: 'Server.String', receiver: 'Server' })).toBe('func (Server).String');
    expect(declLabel({ kind: 'method', name: 'Stack.Push', receiver: '*Stack[T]' })).toBe('func (*Stack[T]).Push');
    expect(declLabel({ kind: 'method', name: 'Map.Get', receiver: 'Map[K, V]' })).toBe('func (Map[K, V]).Get');
  });

  it('keeps `method <name>` for a method without (or with an empty) receiver, and `func` unchanged', () => {
    expect(declLabel({ kind: 'method', name: 'C.f' }, 'a.ts')).toBe('method C.f');
    expect(declLabel({ kind: 'method', name: 'X.Y', receiver: '' }, 'a.go')).toBe('method X.Y');
    expect(declLabel({ kind: 'func', name: 'Foo' }, 'a.go')).toBe('func Foo');
  });

  it('ignores a receiver on a kind other than method, and beats the path rules', () => {
    expect(declLabel({ kind: 'func', name: 'Foo', receiver: '*S' }, 'a.go')).toBe('func Foo');
    expect(declLabel({ kind: 'method', name: 'S.f', receiver: '*S' }, 'a.rs')).toBe('func (*S).f');
    expect(declLabel({ kind: 'method', name: 'S.f', receiver: '*S' }, 'a.kt')).toBe('func (*S).f');
  });

  it('shows only the name for a header (package) unit', () => {
    expect(declLabel({ kind: 'header', name: 'greet' })).toBe('greet');
  });

  it('falls back to the literal "header" for an empty-named header (TypeScript/Markdown)', () => {
    expect(declLabel({ kind: 'header', name: '' })).toBe('header');
  });

  it('shows only the name for a Markdown heading section too', () => {
    expect(declLabel({ kind: 'section', name: '設計' })).toBe('設計');
  });

  it('shows only the name for a TypeScript call statement too', () => {
    expect(declLabel({ kind: 'stmt', name: "describe 'a thing'" })).toBe("describe 'a thing'");
    expect(declLabel({ kind: 'stmt', name: 'createRoot' })).toBe('createRoot');
  });

  it('prefixes every other kind with itself', () => {
    expect(declLabel({ kind: 'func', name: 'Hello' })).toBe('func Hello');
    expect(declLabel({ kind: 'method', name: 'Name' })).toBe('method Name');
    expect(declLabel({ kind: 'type', name: 'Greeter' })).toBe('type Greeter');
    expect(declLabel({ kind: 'const', name: 'Max' })).toBe('const Max');
    expect(declLabel({ kind: 'var', name: 'count' })).toBe('var count');
    expect(declLabel({ kind: 'class', name: 'C' })).toBe('class C');
    expect(declLabel({ kind: 'method', name: 'C.m' })).toBe('method C.m');
    expect(declLabel({ kind: 'interface', name: 'P' })).toBe('interface P');
    expect(declLabel({ kind: 'enum', name: 'E' })).toBe('enum E');
    expect(declLabel({ kind: 'namespace', name: 'Foo' })).toBe('namespace Foo');
  });

  it('keeps the kind prefix for a default-named unit', () => {
    expect(declLabel({ kind: 'func', name: 'default' })).toBe('func default');
    expect(declLabel({ kind: 'class', name: 'default' })).toBe('class default');
    expect(declLabel({ kind: 'const', name: 'default' })).toBe('const default');
  });

  it('prefixes every Rust-only kind with itself, same as Go/TypeScript', () => {
    expect(declLabel({ kind: 'struct', name: 'Foo' }, 'src/lib.rs')).toBe('struct Foo');
    expect(declLabel({ kind: 'trait', name: 'Display' }, 'src/lib.rs')).toBe('trait Display');
    expect(declLabel({ kind: 'impl', name: 'Display for Foo' }, 'src/lib.rs')).toBe('impl Display for Foo');
    expect(declLabel({ kind: 'macro', name: 'foo' }, 'src/lib.rs')).toBe('macro foo');
    expect(declLabel({ kind: 'mod', name: 'tests' }, 'src/lib.rs')).toBe('mod tests');
    expect(declLabel({ kind: 'use', name: 'std::fmt' }, 'src/lib.rs')).toBe('use std::fmt');
  });

  it('labels a Rust file’s func/var as fn/static, since Rust has no bare func/var keyword', () => {
    expect(declLabel({ kind: 'func', name: 'Foo::new' }, 'src/lib.rs')).toBe('fn Foo::new');
    expect(declLabel({ kind: 'func', name: '<Foo as Display>::fmt' }, 'src/lib.rs')).toBe(
      'fn <Foo as Display>::fmt',
    );
    expect(declLabel({ kind: 'var', name: 'COUNT' }, 'src/lib.rs')).toBe('static COUNT');
  });

  it('keeps Go’s plain func/var labels for a non-Rust path, even without one at all', () => {
    expect(declLabel({ kind: 'func', name: 'Hello' })).toBe('func Hello');
    expect(declLabel({ kind: 'func', name: 'Hello' }, 'main.go')).toBe('func Hello');
    expect(declLabel({ kind: 'var', name: 'count' }, 'main.go')).toBe('var count');
  });

  it('does not apply the Rust fn/static label to a .RS or .go path (exact-case, like isRustPath)', () => {
    expect(declLabel({ kind: 'func', name: 'Foo' }, 'src/lib.RS')).toBe('func Foo');
    expect(declLabel({ kind: 'func', name: 'Foo' }, 'main.go')).toBe('func Foo');
  });

  it('labels Java kinds as <kind> <name> (enum and record are class, module-info is module)', () => {
    expect(declLabel({ kind: 'class', name: 'Outer.Inner' }, 'Outer.java')).toBe('class Outer.Inner');
    expect(declLabel({ kind: 'interface', name: 'I' }, 'I.java')).toBe('interface I');
    expect(declLabel({ kind: 'method', name: 'C.C' }, 'C.java')).toBe('method C.C');
    expect(declLabel({ kind: 'module', name: 'com.example.app' }, 'module-info.java')).toBe('module com.example.app');
    expect(declLabel({ kind: 'func', name: 'main' }, 'Main.java')).toBe('func main');
  });

  it('labels C# kinds as <kind> <name> (record is class, record struct is struct, top-level statements are named top-level)', () => {
    expect(declLabel({ kind: 'class', name: 'Point' }, 'Point.cs')).toBe('class Point');
    expect(declLabel({ kind: 'struct', name: 'Outer.Inner' }, 'Outer.cs')).toBe('struct Outer.Inner');
    expect(declLabel({ kind: 'interface', name: 'IFoo' }, 'IFoo.cs')).toBe('interface IFoo');
    expect(declLabel({ kind: 'enum', name: 'Color' }, 'Color.cs')).toBe('enum Color');
    expect(declLabel({ kind: 'delegate', name: 'Handler' }, 'Handler.cs')).toBe('delegate Handler');
    expect(declLabel({ kind: 'method', name: 'C.operator +' }, 'C.cs')).toBe('method C.operator +');
    expect(declLabel({ kind: 'method', name: 'C.this[]' }, 'C.cs')).toBe('method C.this[]');
    expect(declLabel({ kind: 'property', name: 'C.Name' }, 'C.cs')).toBe('property C.Name');
    expect(declLabel({ kind: 'stmt', name: 'top-level' }, 'Program.cs')).toBe('top-level');
  });

  it('labels Python kinds as <kind> <name>, with a stmt shown by its name alone', () => {
    expect(declLabel({ kind: 'func', name: 'main' }, 'app.py')).toBe('func main');
    expect(declLabel({ kind: 'class', name: 'Outer.Inner' }, 'app.py')).toBe('class Outer.Inner');
    expect(declLabel({ kind: 'method', name: 'C.f' }, 'app.py')).toBe('method C.f');
    expect(declLabel({ kind: 'var', name: 'X' }, 'app.py')).toBe('var X');
    expect(declLabel({ kind: 'assign', name: 'Foo.bar' }, 'app.py')).toBe('assign Foo.bar');
    expect(declLabel({ kind: 'type', name: 'X' }, 'types.pyi')).toBe('type X');
    expect(declLabel({ kind: 'stmt', name: 'if __name__ == "__main__"' }, 'app.py')).toBe(
      'if __name__ == "__main__"',
    );
  });

  it('labels a Perl func as sub, a package head as package, and the rest as <kind> <name> (Issue #423)', () => {
    expect(declLabel({ kind: 'func', name: 'f' }, 'lib/Foo.pm')).toBe('sub f');
    expect(declLabel({ kind: 'func', name: 'Other::f' }, 'lib/Foo.pm')).toBe('sub Other::f');
    expect(declLabel({ kind: 'func', name: 'f' }, 'Makefile.PL')).toBe('sub f');
    expect(declLabel({ kind: 'func', name: 'f' }, 't/basic.t')).toBe('sub f');
    expect(declLabel({ kind: 'class', name: 'Foo', key: 'package:Foo' }, 'lib/Foo.pm')).toBe('package Foo');
    expect(declLabel({ kind: 'class', name: 'Foo', key: 'package:Foo' })).toBe('package Foo');
    expect(declLabel({ kind: 'class', name: 'Point', key: 'class:Point' }, 'lib/Point.pm')).toBe('class Point');
    expect(declLabel({ kind: 'var', name: '$VERSION' }, 'lib/Foo.pm')).toBe('var $VERSION');
    expect(declLabel({ kind: 'assign', name: '*foo' }, 'lib/Foo.pm')).toBe('assign *foo');
    expect(declLabel({ kind: 'stmt', name: 'subtest:adds' }, 't/basic.t')).toBe('subtest:adds');
    // Exact-case, like isPerlPath: the sub spelling does not leak onto other languages.
    expect(declLabel({ kind: 'func', name: 'f' }, 'a.PM')).toBe('func f');
    expect(declLabel({ kind: 'func', name: 'f' }, 'main.go')).toBe('func f');
  });

  it('labels C++ kinds as <kind> <name>, but a C++ macro by its name alone', () => {
    expect(declLabel({ kind: 'func', name: 'Foo::bar' }, 'foo.cc')).toBe('func Foo::bar');
    expect(declLabel({ kind: 'method', name: 'Foo::bar' }, 'foo.cc')).toBe('method Foo::bar');
    expect(declLabel({ kind: 'class', name: 'Outer::Inner' }, 'foo.h')).toBe('class Outer::Inner');
    expect(declLabel({ kind: 'union', name: 'U' }, 'foo.h')).toBe('union U');
    expect(declLabel({ kind: 'define', name: 'FOO' }, 'foo.h')).toBe('define FOO');
    expect(declLabel({ kind: 'macro', name: 'TEST(Suite, Name)' }, 'foo_test.cc')).toBe('TEST(Suite, Name)');
    expect(declLabel({ kind: 'macro', name: 'TEST_CASE("x")' }, 'foo_test.cpp')).toBe('TEST_CASE("x")');
    expect(declLabel({ kind: 'stmt', name: 'Q_DECLARE_METATYPE' }, 'foo.h')).toBe('Q_DECLARE_METATYPE');
    // Rust's macro_rules! keeps its `macro` prefix.
    expect(declLabel({ kind: 'macro', name: 'my_macro' }, 'lib.rs')).toBe('macro my_macro');
  });

  it('labels a C file’s macro unit by its name alone, like C++ (Issue #336)', () => {
    expect(declLabel({ kind: 'macro', name: 'TEST_IMPL(x)' }, 'test/test-a.c')).toBe('TEST_IMPL(x)');
    expect(declLabel({ kind: 'func', name: 'main' }, 'main.c')).toBe('func main');
    // `.C` is not C (nor C++ here): the generic label.
    expect(declLabel({ kind: 'macro', name: 'TEST_IMPL(x)' }, 'a.C')).toBe('macro TEST_IMPL(x)');
  });

  it('labels a Swift file’s const as let, and every Swift-only kind as <kind> <name>', () => {
    expect(declLabel({ kind: 'const', name: 'x' }, 'Sources/App/Config.swift')).toBe('let x');
    expect(declLabel({ kind: 'var', name: 'Box.area' }, 'Box.swift')).toBe('var Box.area');
    expect(declLabel({ kind: 'func', name: 'f' }, 'main.swift')).toBe('func f');
    expect(declLabel({ kind: 'method', name: 'Box.init' }, 'Box.swift')).toBe('method Box.init');
    expect(declLabel({ kind: 'struct', name: 'Point' }, 'Point.swift')).toBe('struct Point');
    expect(declLabel({ kind: 'extension', name: 'Point: P' }, 'Point.swift')).toBe('extension Point: P');
    expect(declLabel({ kind: 'protocol', name: 'P' }, 'P.swift')).toBe('protocol P');
    expect(declLabel({ kind: 'actor', name: 'Counter' }, 'Counter.swift')).toBe('actor Counter');
    expect(declLabel({ kind: 'stmt', name: '#Preview "Dark"' }, 'View.swift')).toBe('#Preview "Dark"');
  });

  it('keeps const for a non-Swift path, including .SWIFT (exact-case, like isSwiftPath)', () => {
    expect(declLabel({ kind: 'const', name: 'x' }, 'x.SWIFT')).toBe('const x');
    expect(declLabel({ kind: 'const', name: 'X' }, 'main.ts')).toBe('const X');
    expect(declLabel({ kind: 'const', name: 'X' })).toBe('const X');
  });

  it('leaves stmt and method untouched by the Rust path', () => {
    expect(declLabel({ kind: 'stmt', name: 'define_id! UserId' }, 'src/lib.rs')).toBe('define_id! UserId');
    expect(declLabel({ kind: 'method', name: 'Foo::new' }, 'src/lib.rs')).toBe('method Foo::new');
  });

  it('labels a Kotlin file’s func/const/type as fun/val/typealias', () => {
    expect(declLabel({ kind: 'func', name: 'f' }, 'Main.kt')).toBe('fun f');
    expect(declLabel({ kind: 'func', name: 'String.ext' }, 'Main.kt')).toBe('fun String.ext');
    expect(declLabel({ kind: 'const', name: 'x' }, 'Main.kt')).toBe('val x');
    expect(declLabel({ kind: 'type', name: 'Foo' }, 'Main.kt')).toBe('typealias Foo');
    expect(declLabel({ kind: 'func', name: 'f' }, 'build.gradle.kts')).toBe('fun f');
  });

  it('leaves class/method/interface/stmt/var untouched by the Kotlin path', () => {
    expect(declLabel({ kind: 'class', name: 'C' }, 'Main.kt')).toBe('class C');
    expect(declLabel({ kind: 'class', name: 'C.Companion' }, 'Main.kt')).toBe('class C.Companion');
    expect(declLabel({ kind: 'method', name: 'C.f' }, 'Main.kt')).toBe('method C.f');
    expect(declLabel({ kind: 'interface', name: 'I' }, 'Main.kt')).toBe('interface I');
    expect(declLabel({ kind: 'var', name: 'x' }, 'Main.kt')).toBe('var x');
    expect(declLabel({ kind: 'stmt', name: 'plugins' }, 'build.gradle.kts')).toBe('plugins');
  });

  it('labels a Kotlin object/companion object (key starting with object:) as "object <name>"', () => {
    expect(declLabel({ kind: 'class', name: 'O', key: 'object:O' }, 'Main.kt')).toBe('object O');
    expect(declLabel({ kind: 'class', name: 'C.Companion', key: 'object:C.Companion' }, 'Main.kt')).toBe(
      'object C.Companion',
    );
    // Checked off `key` alone — no `path` needed, since no other language's
    // `class` unit ever produces an `object:`-prefixed key.
    expect(declLabel({ kind: 'class', name: 'O', key: 'object:O' })).toBe('object O');
    // A real (non-object) Kotlin class is unaffected.
    expect(declLabel({ kind: 'class', name: 'C', key: 'class:C' }, 'Main.kt')).toBe('class C');
    // No `key` at all still falls back to the generic label.
    expect(declLabel({ kind: 'class', name: 'O' }, 'Main.kt')).toBe('class O');
  });

  it('does not apply the Kotlin labels to a .KT/.rs/.go path (exact-case, like isKotlinPath)', () => {
    expect(declLabel({ kind: 'func', name: 'f' }, 'Main.KT')).toBe('func f');
    expect(declLabel({ kind: 'func', name: 'f' }, 'src/lib.rs')).toBe('fn f');
    expect(declLabel({ kind: 'func', name: 'f' }, 'main.go')).toBe('func f');
  });
});

function declRef(overrides: Partial<DeclRef> = {}): DeclRef {
  return {
    path: 'a.go',
    key: 'k',
    name: 'Foo',
    kind: 'func',
    start_line: 10,
    end_line: 20,
    in_repo: true,
    in_diff: false,
    status: null,
    viewed: null,
    changed_since_viewed: null,
    is_definition_site: false,
    name_span: null,
    resolved_line: 10,
    resolved_char: 0,
    narrowed: false,
    head_end_line: null,
    ...overrides,
  };
}

describe('peekLabel', () => {
  it('passes the receiver through for a Go method (Issue #1036)', () => {
    expect(peekLabel(declRef({ kind: 'method', name: 'Server.Handle', key: 'method:Server.Handle', receiver: '*Server' }))).toBe('func (*Server).Handle');
  });

  it('keeps the bare resolved name when narrowed', () => {
    expect(peekLabel(declRef({ kind: 'method', name: 'field', key: 'method:Server.Handle', narrowed: true }))).toBe('field');
  });
});

describe('declContains', () => {
  it('is true for a line inside the target’s range, in the same file', () => {
    expect(declContains(declRef({ path: 'a.go', start_line: 10, end_line: 20 }), 'a.go', 15)).toBe(true);
  });

  it('is false one line before start_line', () => {
    expect(declContains(declRef({ path: 'a.go', start_line: 10, end_line: 20 }), 'a.go', 9)).toBe(false);
  });

  it('is false one line after end_line', () => {
    expect(declContains(declRef({ path: 'a.go', start_line: 10, end_line: 20 }), 'a.go', 21)).toBe(false);
  });

  it('is false for a line inside the range but in a different file', () => {
    expect(declContains(declRef({ path: 'a.go', start_line: 10, end_line: 20 }), 'b.go', 15)).toBe(false);
  });

  it('is true on a single-line declaration’s own line', () => {
    expect(declContains(declRef({ path: 'a.go', start_line: 12, end_line: 12 }), 'a.go', 12)).toBe(true);
  });

  it('uses the unit’s own end (head_end_line) when end_line was extended to a whole type (#952)', () => {
    const type = declRef({ path: 'a.ts', start_line: 10, end_line: 30, head_end_line: 12 });
    // Inside a method of the type: not "inside" the head, so the type's card opens.
    expect(declContains(type, 'a.ts', 20)).toBe(false);
    // On the head itself: inside.
    expect(declContains(type, 'a.ts', 11)).toBe(true);
    expect(declContains(type, 'a.ts', 12)).toBe(true);
    expect(declContains(type, 'a.ts', 13)).toBe(false);
  });
});

describe('liveDeclState', () => {
  it('reads status/viewed/changed off the live entry when the declaration is in the diff and the entry is found', () => {
    const ref = declRef({ in_diff: true, key: 'k', status: 'modified', viewed: false, changed_since_viewed: false });
    const entry = decl({ key: 'k', status: 'added', viewed: true, changed_since_viewed: true });
    expect(liveDeclState(ref, entry)).toEqual({ status: 'added', viewed: true, changed: true });
  });

  it('falls back to the frozen DeclRef fields when the declaration is not in the diff', () => {
    const ref = declRef({ in_diff: false, key: 'k', status: null, viewed: null, changed_since_viewed: null });
    const entry = decl({ key: 'k', status: 'added', viewed: true, changed_since_viewed: true });
    expect(liveDeclState(ref, entry)).toEqual({ status: null, viewed: null, changed: false });
  });

  it('falls back to the frozen DeclRef fields when the DeclRef has no key', () => {
    const ref = declRef({ in_diff: true, key: null, status: null, viewed: null, changed_since_viewed: null });
    const entry = decl({ key: 'k', status: 'added', viewed: true, changed_since_viewed: true });
    expect(liveDeclState(ref, entry)).toEqual({ status: null, viewed: null, changed: false });
  });

  it('falls back to the frozen DeclRef fields when there is no live entry yet (diff not loaded, or key not found)', () => {
    const ref = declRef({
      in_diff: true,
      key: 'k',
      status: 'modified',
      viewed: false,
      changed_since_viewed: true,
    });
    expect(liveDeclState(ref, undefined)).toEqual({ status: 'modified', viewed: false, changed: true });
  });

  it('defaults changed to false in the fallback when the DeclRef itself has no changed_since_viewed', () => {
    const ref = declRef({ in_diff: false, key: null, status: null, viewed: null, changed_since_viewed: null });
    expect(liveDeclState(ref, undefined)).toEqual({ status: null, viewed: null, changed: false });
  });
});

describe('willViewingFlipFileViewed', () => {
  it('is true when the given key is the only unviewed CHANGED declaration left', () => {
    const entry = file('a.go', [
      { key: 'a1', kind: 'func', name: 'A1', status: 'modified', viewed: true, changed_since_viewed: false, since_viewed: false },
      { key: 'a2', kind: 'func', name: 'A2', status: 'added', viewed: false, changed_since_viewed: false, since_viewed: false },
    ]);
    expect(willViewingFlipFileViewed(entry, 'a2')).toBe(true);
  });

  it('is false when another CHANGED declaration is still unviewed', () => {
    const entry = file('a.go', [
      { key: 'a1', kind: 'func', name: 'A1', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: false },
      { key: 'a2', kind: 'func', name: 'A2', status: 'added', viewed: false, changed_since_viewed: false, since_viewed: false },
    ]);
    expect(willViewingFlipFileViewed(entry, 'a2')).toBe(false);
  });

  it('ignores unchanged declarations entirely — never blocks the flip, never causes one on its own', () => {
    const entry = file('a.go', [
      { key: 'a1', kind: 'func', name: 'A1', status: 'unchanged', viewed: false, changed_since_viewed: false, since_viewed: false },
      { key: 'a2', kind: 'func', name: 'A2', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: false },
    ]);
    expect(willViewingFlipFileViewed(entry, 'a2')).toBe(true);
  });

  it('is false for a file with no changed declarations at all (decls null, or all unchanged)', () => {
    expect(willViewingFlipFileViewed(file('a.txt', null), 'a1')).toBe(false);
    const allUnchanged = file('a.go', [
      { key: 'a1', kind: 'func', name: 'A1', status: 'unchanged', viewed: false, changed_since_viewed: false, since_viewed: false },
    ]);
    expect(willViewingFlipFileViewed(allUnchanged, 'a1')).toBe(false);
  });

  it('a deleted declaration counts as changed — true when it is the last one left, false when it blocks the flip', () => {
    const deletedIsLast = file('a.go', [
      { key: 'a1', kind: 'func', name: 'A1', status: 'modified', viewed: true, changed_since_viewed: false, since_viewed: false },
      { key: 'a2', kind: 'func', name: 'A2', status: 'deleted', viewed: false, changed_since_viewed: false, since_viewed: false },
    ]);
    expect(willViewingFlipFileViewed(deletedIsLast, 'a2')).toBe(true);

    const deletedBlocks = file('a.go', [
      { key: 'a1', kind: 'func', name: 'A1', status: 'deleted', viewed: false, changed_since_viewed: false, since_viewed: false },
      { key: 'a2', kind: 'func', name: 'A2', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: false },
    ]);
    expect(willViewingFlipFileViewed(deletedBlocks, 'a2')).toBe(false);
  });

  it('is false when the given key is already viewed — there is nothing left for it to flip', () => {
    const entry = file('a.go', [
      { key: 'a1', kind: 'func', name: 'A1', status: 'modified', viewed: true, changed_since_viewed: false, since_viewed: false },
    ]);
    expect(willViewingFlipFileViewed(entry, 'a1')).toBe(false);
  });

  it('is false when the key is unchanged or not one of the file\'s declarations at all', () => {
    const entry = file('a.go', [
      { key: 'a1', kind: 'func', name: 'A1', status: 'unchanged', viewed: false, changed_since_viewed: false, since_viewed: false },
      { key: 'a2', kind: 'func', name: 'A2', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: false },
    ]);
    expect(willViewingFlipFileViewed(entry, 'a1')).toBe(false); // unchanged
    expect(willViewingFlipFileViewed(entry, 'does-not-exist')).toBe(false); // unknown key
  });

  it('is false when the file is already viewed, regardless of the declarations', () => {
    const entry = {
      ...file('a.go', [
        { key: 'a1', kind: 'func', name: 'A1', status: 'modified', viewed: false, changed_since_viewed: false, since_viewed: false },
      ]),
      viewed: true,
    };
    expect(willViewingFlipFileViewed(entry, 'a1')).toBe(false);
  });
});

describe('chainLinkViewed (Issue #606)', () => {
  it('is null for an unchanged declaration whatever its viewed is', () => {
    expect(chainLinkViewed({ status: 'unchanged', viewed: true, changed: false })).toBe(null);
    expect(chainLinkViewed({ status: 'unchanged', viewed: false, changed: false })).toBe(null);
  });

  it('is the live viewed for a changed declaration, and null when there is none', () => {
    expect(chainLinkViewed({ status: 'modified', viewed: true, changed: false })).toBe(true);
    expect(chainLinkViewed({ status: 'added', viewed: false, changed: false })).toBe(false);
    expect(chainLinkViewed({ status: null, viewed: null, changed: false })).toBe(null);
  });
});

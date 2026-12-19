import { describe, expect, it } from 'vitest';

import type { DeclRef } from '../api/types';
import { resolveDefinitionCandidates } from './definitionCandidates';

function decl(over: Partial<DeclRef>): DeclRef {
  return {
    path: 'a.ts',
    key: 'func:a',
    name: 'a',
    kind: 'func',
    start_line: 1,
    end_line: 3,
    in_repo: true,
    in_diff: false,
    status: null,
    viewed: null,
    changed_since_viewed: null,
    is_definition_site: true,
    name_span: null,
    resolved_line: 1,
    resolved_char: 0,
    narrowed: false,
    head_end_line: null,
    ...over,
  };
}

const never = () => false;

describe('resolveDefinitionCandidates', () => {
  it('no targets: not found', () => {
    expect(resolveDefinitionCandidates([], never)).toEqual({ kind: 'not-found' });
  });

  it('a candidate inside an extended type (class + its constructor, tsc) is dropped; one outside stays (#952)', () => {
    const cls = decl({ key: 'class:Counter', kind: 'class', start_line: 1, end_line: 25, head_end_line: 7 });
    const ctor = decl({ key: 'method:Counter.constructor', kind: 'method', start_line: 8, end_line: 11 });
    expect(resolveDefinitionCandidates([cls, ctor], never)).toEqual({ kind: 'one', target: cls });
    // The order does not matter, nor does `narrowed`.
    expect(resolveDefinitionCandidates([ctor, cls], never)).toEqual({ kind: 'one', target: cls });
    const narrowedCtor = { ...ctor, narrowed: true };
    expect(resolveDefinitionCandidates([cls, narrowedCtor], never)).toEqual({ kind: 'one', target: cls });
    // Outside the type (another file, or other lines): still a candidate.
    const other = decl({ key: 'func:other', start_line: 30, end_line: 32 });
    const elsewhere = decl({ path: 'b.ts', key: 'method:Counter.constructor', start_line: 8, end_line: 11 });
    expect(resolveDefinitionCandidates([cls, ctor, other], never)).toEqual({ kind: 'many', candidates: [cls, other] });
    expect(resolveDefinitionCandidates([cls, elsewhere], never)).toEqual({ kind: 'many', candidates: [cls, elsewhere] });
  });

  it('an implementation inside an extended type is kept: the list tells how many (#952)', () => {
    const cls = decl({ key: 'class:Outer', kind: 'class', start_line: 1, end_line: 25, head_end_line: 7 });
    const anon = decl({ key: 'method:Outer.run', kind: 'method', start_line: 8, end_line: 11 });
    expect(resolveDefinitionCandidates([cls, anon], never, false)).toEqual({ kind: 'many', candidates: [cls, anon] });
    expect(resolveDefinitionCandidates([cls, anon], never)).toEqual({ kind: 'one', target: cls });
  });

  it('a last member overrunning the extended range (blank lines after the closing brace) is still dropped (#1288)', () => {
    const cls = decl({ key: 'class:WithCtor', kind: 'class', start_line: 1, end_line: 8, head_end_line: 4 });
    const ctor = decl({ key: 'method:WithCtor.constructor', kind: 'method', start_line: 5, end_line: 9 });
    expect(resolveDefinitionCandidates([cls, ctor], never)).toEqual({ kind: 'one', target: cls });
    expect(resolveDefinitionCandidates([ctor, cls], never)).toEqual({ kind: 'one', target: cls });
    // A candidate starting on the extended range's last line is dropped; one starting after it stays.
    const onClose = decl({ key: 'func:onClose', start_line: 8, end_line: 8 });
    expect(resolveDefinitionCandidates([cls, onClose], never)).toEqual({ kind: 'one', target: cls });
    const after = decl({ key: 'func:after', start_line: 9, end_line: 12 });
    expect(resolveDefinitionCandidates([cls, after], never)).toEqual({ kind: 'many', candidates: [cls, after] });
    // An implementation (not dropping) keeps the overrunning one too.
    expect(resolveDefinitionCandidates([cls, ctor], never, false)).toEqual({ kind: 'many', candidates: [cls, ctor] });
  });

  it('candidates that are not extended are kept apart as before', () => {
    const cls = decl({ key: 'class:Counter', kind: 'class', start_line: 1, end_line: 7 });
    const ctor = decl({ key: 'method:Counter.constructor', kind: 'method', start_line: 8, end_line: 11 });
    expect(resolveDefinitionCandidates([cls, ctor], never)).toEqual({ kind: 'many', candidates: [cls, ctor] });
  });

  it('one target is opened as is', () => {
    const t = decl({});
    expect(resolveDefinitionCandidates([t], never)).toEqual({ kind: 'one', target: t });
  });

  it('everything already visible: nothing', () => {
    expect(resolveDefinitionCandidates([decl({}), decl({ key: 'func:b' })], () => true)).toEqual({ kind: 'none' });
  });

  it('only outside-the-repo targets left: outside', () => {
    const out = decl({ in_repo: false, path: '/goroot/x.go' });
    expect(resolveDefinitionCandidates([out], never)).toEqual({ kind: 'outside' });
    // A visible one is dropped first, so an outside one alone is what is left.
    const seen = decl({ key: 'func:seen' });
    expect(resolveDefinitionCandidates([seen, out], (t) => t === seen)).toEqual({ kind: 'outside' });
  });

  it('drops the visible one and opens the single remaining one', () => {
    const seen = decl({ key: 'class:C' });
    const other = decl({ key: 'interface:C', start_line: 10, end_line: 12 });
    expect(resolveDefinitionCandidates([seen, other], (t) => t === seen)).toEqual({ kind: 'one', target: other });
  });

  it('drops outside targets among in-repo ones', () => {
    const a = decl({ key: 'func:a' });
    const out = decl({ key: 'func:o', in_repo: false });
    const b = decl({ key: 'func:b' });
    expect(resolveDefinitionCandidates([a, out, b], never)).toEqual({ kind: 'many', candidates: [a, b] });
  });

  it('merges non-narrowed candidates of the same unit (same path + key), keeping the first', () => {
    const first = decl({ key: 'class:C', resolved_line: 2 });
    const second = decl({ key: 'class:C', resolved_line: 8 });
    expect(resolveDefinitionCandidates([first, second], never)).toEqual({ kind: 'one', target: first });
  });

  it('keeps narrowed candidates with different ranges apart (a def on each side of an if / else)', () => {
    const a = decl({ key: 'stmt:if FANCY', narrowed: true, start_line: 10, end_line: 11 });
    const b = decl({ key: 'stmt:if FANCY', narrowed: true, start_line: 15, end_line: 16 });
    expect(resolveDefinitionCandidates([a, b], never)).toEqual({ kind: 'many', candidates: [a, b] });
  });

  it('merges narrowed candidates with the same key and range', () => {
    const a = decl({ key: 'stmt:if FANCY', narrowed: true, start_line: 10, end_line: 11, resolved_line: 10 });
    const b = decl({ key: 'stmt:if FANCY', narrowed: true, start_line: 10, end_line: 11, resolved_line: 11 });
    expect(resolveDefinitionCandidates([a, b], never)).toEqual({ kind: 'one', target: a });
  });

  it('drops a narrowed candidate inside the whole unit of the same key, whichever comes first', () => {
    const whole = decl({ key: 'func:f', narrowed: false, start_line: 1, end_line: 5 });
    const inside = decl({ key: 'func:f', narrowed: true, start_line: 4, end_line: 5 });
    expect(resolveDefinitionCandidates([whole, inside], never)).toEqual({ kind: 'one', target: whole });
    expect(resolveDefinitionCandidates([inside, whole], never)).toEqual({ kind: 'one', target: whole });
  });

  it('keeps a narrowed candidate outside the whole unit range, or of another key or file', () => {
    const whole = decl({ key: 'func:f', narrowed: false, start_line: 1, end_line: 5 });
    const outside = decl({ key: 'func:f', narrowed: true, start_line: 8, end_line: 9 });
    const otherKey = decl({ key: 'func:g', narrowed: true, start_line: 2, end_line: 3 });
    const otherFile = decl({ path: 'b.ts', key: 'func:f', narrowed: true, start_line: 2, end_line: 3 });
    expect(resolveDefinitionCandidates([whole, outside, otherKey, otherFile], never)).toEqual({
      kind: 'many',
      candidates: [whole, outside, otherKey, otherFile],
    });
  });

  it('the same key in another file is another unit', () => {
    const a = decl({ path: 'a.ts' });
    const b = decl({ path: 'b.ts' });
    expect(resolveDefinitionCandidates([a, b], never)).toEqual({ kind: 'many', candidates: [a, b] });
  });

  it('without a key, the resolved position decides', () => {
    const a = decl({ key: null, resolved_line: 4, resolved_char: 2 });
    const same = decl({ key: null, resolved_line: 4, resolved_char: 2 });
    const other = decl({ key: null, resolved_line: 4, resolved_char: 7 });
    expect(resolveDefinitionCandidates([a, same], never)).toEqual({ kind: 'one', target: a });
    expect(resolveDefinitionCandidates([a, same, other], never)).toEqual({ kind: 'many', candidates: [a, other] });
  });

  it('keeps the server order', () => {
    const x = decl({ key: 'x' });
    const y = decl({ key: 'y' });
    const z = decl({ key: 'z' });
    expect(resolveDefinitionCandidates([z, x, y], never)).toEqual({ kind: 'many', candidates: [z, x, y] });
  });
});

import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import type { CallMark, DeclRef, LspDefinitionResponse } from '../api/types';
import { translator } from '../i18n';
import { implementationProbeStep, onImplementationsMark, shouldProbeImplementation } from './interfaceClick';

const decl = (over: Partial<DeclRef> = {}): DeclRef =>
  ({ path: 'src/a.ts', key: 'k', start_line: 1, end_line: 3, resolved_line: 2, in_repo: true, narrowed: false, head_end_line: null, ...over }) as DeclRef;
const data = (...targets: DeclRef[]): LspDefinitionResponse => ({ targets });
const mark = (over: Partial<CallMark> = {}): CallMark =>
  ({ line: 1, start: 4, end: 9, kind: 'changed', implementations: { changed: 1, not_viewed: 1, changed_since_viewed: 0 }, ...over }) as CallMark;

const base = {
  language: 'java',
  error: null as unknown,
  data: undefined as LspDefinitionResponse | undefined,
  fetching: false,
  latest: true,
  definition: null as DeclRef | null,
  visible: () => false,
  isClickSite: () => false,
  t: translator('en'),
};

describe('shouldProbeImplementation', () => {
  it('only for one narrowed target in the repository', () => {
    const target = decl({ narrowed: true });
    expect(shouldProbeImplementation({ kind: 'target', target })).toBe(true);
    expect(shouldProbeImplementation({ kind: 'target', target: decl() })).toBe(false);
    expect(shouldProbeImplementation({ kind: 'target', target: decl({ narrowed: true, in_repo: false }) })).toBe(false);
    expect(shouldProbeImplementation({ kind: 'many', candidates: [target, target] })).toBe(false);
    expect(shouldProbeImplementation({ kind: 'flash', line: 1 })).toBe(false);
    expect(shouldProbeImplementation({ kind: 'idle' })).toBe(false);
  });
});

describe('onImplementationsMark', () => {
  it('is true on a mark with implementations covering the word', () => {
    expect(onImplementationsMark([mark()], 4)).toBe(true);
    expect(onImplementationsMark([mark()], 8)).toBe(true);
  });
  it('is false outside the range, on a plain mark and without marks', () => {
    expect(onImplementationsMark([mark()], 9)).toBe(false);
    expect(onImplementationsMark([mark()], 3)).toBe(false);
    expect(onImplementationsMark([mark({ implementations: undefined })], 4)).toBe(false);
    expect(onImplementationsMark(undefined, 4)).toBe(false);
  });
  it('is false on a ring, also one through an interface with no changed implementation (Issue #1367)', () => {
    const none = { changed: 0, not_viewed: 0, changed_since_viewed: 0 };
    expect(onImplementationsMark([mark({ kind: 'unchanged', implementations: none })], 4)).toBe(false);
    expect(onImplementationsMark([mark({ kind: 'outside', implementations: undefined })], 4)).toBe(false);
  });
});

describe('implementationProbeStep', () => {
  const impl = decl({ path: 'src/impl.ts', key: 'class:Impl', start_line: 10, end_line: 20 });

  it('is idle until there is an answer', () => {
    expect(implementationProbeStep(base)).toEqual({ kind: 'idle' });
  });
  it('is idle while the (cached) answer is being asked again, unless it failed', () => {
    expect(implementationProbeStep({ ...base, fetching: true, data: data() })).toEqual({ kind: 'idle' });
    expect(implementationProbeStep({ ...base, fetching: true, error: new ApiError(500, 'x') })).toEqual({ kind: 'fallback' });
  });
  it('drops a superseded click, answered or not', () => {
    expect(implementationProbeStep({ ...base, latest: false })).toEqual({ kind: 'drop' });
    expect(implementationProbeStep({ ...base, latest: false, data: data(impl) })).toEqual({ kind: 'drop' });
  });
  it('falls back on an error, not ready included', () => {
    expect(implementationProbeStep({ ...base, error: new ApiError(500, 'x') })).toEqual({ kind: 'fallback' });
    expect(implementationProbeStep({ ...base, error: new ApiError(503, 'x', undefined, undefined, 'starting') })).toEqual({ kind: 'fallback' });
  });
  it('falls back on an empty answer', () => {
    expect(implementationProbeStep({ ...base, data: data() })).toEqual({ kind: 'fallback' });
  });
  it('switches to one implementation', () => {
    expect(implementationProbeStep({ ...base, data: data(impl) })).toEqual({ kind: 'switch', step: { kind: 'target', target: impl } });
  });
  it('switches to a list when several are left', () => {
    const other = decl({ path: 'src/other.ts', key: 'class:O' });
    expect(implementationProbeStep({ ...base, data: data(impl, other) })).toEqual({ kind: 'switch', step: { kind: 'many', candidates: [impl, other] } });
  });
  it('falls back when only out-of-repo, narrowed or the definition itself remain', () => {
    const def = decl({ narrowed: true, path: 'src/i.ts', start_line: 2, end_line: 2 });
    expect(implementationProbeStep({ ...base, data: data({ ...impl, in_repo: false }) })).toEqual({ kind: 'fallback' });
    expect(implementationProbeStep({ ...base, data: data(decl({ narrowed: true })) })).toEqual({ kind: 'fallback' });
    expect(implementationProbeStep({ ...base, definition: def, data: data({ ...def, narrowed: false }) })).toEqual({ kind: 'fallback' });
  });
  it('does not drop the definition filter without a definition (the mark path)', () => {
    const same = decl({ path: 'src/i.ts', start_line: 2, end_line: 2 });
    expect(implementationProbeStep({ ...base, definition: null, data: data(same) }).kind).toBe('switch');
  });
  it('falls back when the narrowing leaves nothing to open (already on screen)', () => {
    expect(implementationProbeStep({ ...base, data: data(impl), visible: () => true })).toEqual({ kind: 'fallback' });
  });
  it('passes the whole answer to the narrowing: the other interface method joins a list', () => {
    const iface = decl({ path: 'src/i2.ts', key: 'iface:M', narrowed: true });
    expect(implementationProbeStep({ ...base, data: data(impl, iface) })).toEqual({ kind: 'switch', step: { kind: 'many', candidates: [impl, iface] } });
  });
});

import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import type { DeclRef, LspDefinitionResponse, LspState } from '../api/types';
import { clickSiteToast, definitionErrorToast, isClickedWord, definitionStep, outsideRepoToast, pendingGaveUpToast, pendingStartToast } from './peekOutcome';
import type { LspTargetKind } from './peekOutcome';
import { translator } from '../i18n';
import { modKeyName } from './platform';

const tEn = translator('en');

const decl = (over: Partial<DeclRef> = {}): DeclRef => ({ path: 'src/a.ts', resolved_line: 7, in_repo: true, ...over }) as DeclRef;
const data = (...targets: DeclRef[]): LspDefinitionResponse => ({ targets });
const api = (status: number, over: { state?: LspState; reason?: string; code?: string; preparing?: string; message?: string } = {}) =>
  new ApiError(status, over.message ?? 'm', undefined, undefined, over.state, over.reason, over.code, over.preparing);

const base = {
  kind: 'definition' as LspTargetKind,
  language: 'swift',
  error: null as unknown,
  data: undefined as LspDefinitionResponse | undefined,
  latest: true,
  expired: false,
  sawNotReady: false,
  visible: () => false,
  isClickSite: () => false,
  t: tEn,
};

describe('definitionStep (docs/design.md §8 「出ない理由を見せる」, ピーク)', () => {
  it('is idle until there is an answer', () => {
    expect(definitionStep(base)).toEqual({ kind: 'idle' });
  });

  it('says nothing, with no toast, on a `remote_forbidden` (a route the outward listener does not serve, docs/design.md §91)', () => {
    expect(definitionStep({ ...base, error: api(403, { code: 'remote_forbidden' }) })).toEqual({ kind: 'drop', toast: null });
  });

  it('opens a target', () => {
    const target = decl();
    expect(definitionStep({ ...base, data: data(target) })).toEqual({ kind: 'target', target });
  });

  it('flashes the resolved line instead of a toast when the target is already on screen', () => {
    expect(definitionStep({ ...base, data: data(decl({ resolved_line: 12 })), visible: () => true })).toEqual({
      kind: 'flash',
      line: 12,
    });
  });

  it('asks which one when two distinct definitions are left (docs/design.md §10)', () => {
    const a = decl({ key: 'interface:W' });
    const b = decl({ key: 'class:W' });
    expect(definitionStep({ ...base, data: data(a, b) })).toEqual({ kind: 'many', candidates: [a, b] });
  });

  it('flashes the first visible target when all of several are on screen', () => {
    const a = decl({ key: 'interface:W', resolved_line: 3 });
    const b = decl({ key: 'class:W', resolved_line: 9 });
    expect(definitionStep({ ...base, data: data(a, b), visible: () => true })).toEqual({ kind: 'flash', line: 3 });
  });

  it('opens the one left when the others are on screen', () => {
    const seen = decl({ key: 'class:W', resolved_line: 3 });
    const other = decl({ key: 'interface:W', resolved_line: 9 });
    expect(definitionStep({ ...base, data: data(seen, other), visible: (t) => t === seen })).toEqual({ kind: 'target', target: other });
  });

  it('hands over the outside target when nothing is visible and all are outside', () => {
    const out = decl({ key: 'class:W', in_repo: false });
    expect(definitionStep({ ...base, data: data(out, decl({ key: 'x', in_repo: false, resolved_line: 2 })) })).toEqual({ kind: 'target', target: out });
  });

  it('flashes the visible one when the rest are outside the repository', () => {
    const seen = decl({ key: 'class:W', resolved_line: 4 });
    const out = decl({ key: 'x', in_repo: false, resolved_line: 2 });
    expect(definitionStep({ ...base, data: data(out, seen), visible: (t) => t === seen })).toEqual({ kind: 'flash', line: 4 });
  });

  it('keeps the old toast for no definition', () => {
    expect(definitionStep({ ...base, data: data() })).toEqual({ kind: 'drop', toast: { text: 'No definition found', tone: 'info' } });
  });

  it('words the implementation click: No implementation found', () => {
    expect(definitionStep({ ...base, kind: 'implementation', data: data() })).toEqual({
      kind: 'drop',
      toast: { text: 'No implementation found', tone: 'info' },
    });
  });

  it('turns an implementation error into its toast; a reason stays the definition wording', () => {
    expect(definitionStep({ ...base, kind: 'implementation', error: api(422, { message: 'nope' }) })).toEqual({
      kind: 'drop',
      toast: { text: 'Failed to resolve implementation: nope', tone: 'danger' },
    });
    expect(definitionStep({ ...base, kind: 'implementation', error: api(503, { state: 'failed' }) })).toEqual({
      kind: 'drop',
      toast: { text: 'Swift language server failed', tone: 'info' },
    });
  });

  it('keeps the wait toasts of a not-ready implementation click', () => {
    const step = definitionStep({ ...base, kind: 'implementation', language: 'go', error: api(503, { state: 'starting' }) });
    expect(step).toMatchObject({ kind: 'wait', toast: { text: "Go language server starting… — the peek opens when it's ready" } });
  });

  describe('while the server is not ready', () => {
    it('waits and tells once that the peek opens when ready', () => {
      const step = definitionStep({ ...base, language: 'java', error: api(503, { state: 'starting' }) });
      expect(step).toEqual({
        kind: 'wait',
        toast: { text: "Java language server starting… — the peek opens when it's ready", tone: 'info' },
        preparing: false,
      });
      expect(definitionStep({ ...base, error: api(503, { state: 'starting' }), sawNotReady: true })).toEqual({ kind: 'wait', toast: null, preparing: false });
    });

    it('names the worktree when it is being prepared', () => {
      const step = definitionStep({ ...base, error: api(503, { state: 'starting', preparing: 'worktree' }) });
      expect(step).toEqual({ kind: 'wait', toast: { text: "Preparing worktree… — the peek opens when it's ready", tone: 'info' }, preparing: true });
    });

    it('names the setup script while it runs (docs/design.md §39)', () => {
      const step = definitionStep({ ...base, error: api(503, { state: 'starting', preparing: 'setup' }) });
      expect(step).toEqual({ kind: 'wait', toast: { text: "Running setup script… — the peek opens when it's ready", tone: 'info' }, preparing: 'setup' });
    });

    it('gives up after the timeout with the still-starting toast', () => {
      expect(definitionStep({ ...base, language: 'csharp', error: api(503, { state: 'starting' }), sawNotReady: true, expired: true })).toEqual({
        kind: 'drop',
        toast: { text: `C# language server is still starting — ${modKeyName}+Click again later`, tone: 'info' },
      });
    });

    it('gives up with the setup script wording while it is what the click waited for', () => {
      expect(definitionStep({ ...base, error: api(503, { state: 'starting', preparing: 'setup' }), sawNotReady: true, expired: true })).toEqual({
        kind: 'drop',
        toast: { text: `Setup script is still running — ${modKeyName}+Click again later`, tone: 'info' },
      });
    });

    it('names the setup script in a late give-up too, when the answer comes after the timeout (y2)', () => {
      const step = definitionStep({ ...base, error: api(500, { message: 'boom' }), sawNotReady: 'setup', expired: true });
      expect(step).toEqual({ kind: 'drop', toast: { text: `Setup script is still running — ${modKeyName}+Click again later`, tone: 'info' } });
    });

    it('drops silently when a newer click replaced this one', () => {
      expect(definitionStep({ ...base, error: api(503, { state: 'starting' }), latest: false })).toEqual({ kind: 'drop', toast: null });
      expect(definitionStep({ ...base, error: api(503, { state: 'starting' }), latest: false, expired: true })).toEqual({
        kind: 'drop',
        toast: null,
      });
    });
  });

  it('drops silently an answer that comes after the click was superseded', () => {
    expect(definitionStep({ ...base, data: data(decl()), latest: false })).toEqual({ kind: 'drop', toast: null });
    expect(definitionStep({ ...base, data: data(decl()), latest: false, sawNotReady: true, expired: true })).toEqual({
      kind: 'drop',
      toast: null,
    });
    expect(definitionStep({ ...base, error: api(504), latest: false })).toEqual({ kind: 'drop', toast: null });
  });

  it('gives up out loud when the answer (a target or another error) arrives after the timeout it waited out', () => {
    const gaveUp = { kind: 'drop', toast: { text: `Swift language server is still starting — ${modKeyName}+Click again later`, tone: 'info' } };
    expect(definitionStep({ ...base, data: data(decl()), sawNotReady: true, expired: true })).toEqual(gaveUp);
    expect(definitionStep({ ...base, data: data(), sawNotReady: true, expired: true })).toEqual(gaveUp);
    expect(definitionStep({ ...base, error: api(504), sawNotReady: true, expired: true })).toEqual(gaveUp);
  });

  it('waits on a 503 off like a starting server, and gives up out loud when late', () => {
    const off = api(503, { state: 'off' });
    expect(definitionStep({ ...base, error: off })).toMatchObject({ kind: 'wait' });
    expect(definitionStep({ ...base, error: off, sawNotReady: true, expired: true })).toEqual({
      kind: 'drop',
      toast: { text: `Swift language server is still starting — ${modKeyName}+Click again later`, tone: 'info' },
    });
  });

  it('says the reason of a late failure that has one, instead of still starting', () => {
    const late = { ...base, sawNotReady: true, expired: true };
    expect(definitionStep({ ...late, error: api(503, { state: 'failed' }) })).toEqual({
      kind: 'drop',
      toast: { text: 'Swift language server failed', tone: 'info' },
    });
    expect(definitionStep({ ...late, error: api(503, { state: 'untrusted' }) }).kind).toBe('drop');
    expect(definitionStep({ ...late, error: api(503, { state: 'untrusted' }) })).toMatchObject({
      toast: { text: 'Swift features are off for this PR' },
    });
    expect(definitionStep({ ...late, error: api(503, { state: 'ready' }) })).toMatchObject({ toast: { text: 'Language server error' } });
    expect(definitionStep({ ...late, error: api(422, { code: 'not_served', reason: 'App' }) })).toMatchObject({
      toast: { text: 'Not in the Swift package the language server opened (App)' },
    });
  });

  it('gives up with the same toast when the first not-ready answer already arrives past the timeout', () => {
    expect(definitionStep({ ...base, error: api(503, { state: 'starting' }), sawNotReady: false, expired: true })).toEqual({
      kind: 'drop',
      toast: { text: `Swift language server is still starting — ${modKeyName}+Click again later`, tone: 'info' },
    });
  });

  it('opens a late answer when the click never waited (no not-ready answer before)', () => {
    expect(definitionStep({ ...base, data: data(decl()), expired: true })).toMatchObject({ kind: 'target' });
  });

  it('does not give up on an answer that arrives in time after a not-ready one', () => {
    expect(definitionStep({ ...base, data: data(decl()), sawNotReady: true })).toMatchObject({ kind: 'target' });
  });

  it('turns an error into its toast', () => {
    expect(definitionStep({ ...base, error: api(503, { state: 'failed' }) })).toEqual({
      kind: 'drop',
      toast: { text: 'Swift language server failed', tone: 'info' },
    });
  });
});

describe('toasts', () => {
  it('words an implementation failure and the outside-the-repository toast', () => {
    expect(definitionErrorToast(api(504, { message: 'timed out' }), 'go', tEn, 'implementation')).toEqual({
      text: 'Failed to resolve implementation: timed out',
      tone: 'danger',
    });
    expect(definitionErrorToast(api(422, { message: '' }), 'go', tEn, 'implementation').text).toBe('Failed to resolve implementation');
    expect(outsideRepoToast('definition', tEn)).toBe("Definition is outside the repository — can't peek");
    expect(outsideRepoToast('implementation', tEn)).toBe("Implementation is outside the repository — can't peek");
    const tJa = translator('ja');
    expect(outsideRepoToast('implementation', tJa)).toBe('実装がリポジトリの外にあるためピークできません');
    expect(definitionErrorToast(api(422, { message: 'x' }), 'go', tJa, 'implementation').text).toBe('実装を解決できませんでした（x）');
    expect(definitionStep({ ...base, kind: 'implementation', t: tJa, data: data() })).toMatchObject({ toast: { text: '実装が見つかりませんでした' } });
    expect(tJa('diff.peek.implementations', { n: 3 })).toBe('実装3件');
  });

  it('words the pending-click toasts', () => {
    expect(pendingStartToast('go', false, tEn).text).toBe("Go language server starting… — the peek opens when it's ready");
    expect(pendingGaveUpToast('go', tEn).text).toBe(`Go language server is still starting — ${modKeyName}+Click again later`);
  });

  it('uses the reason for failed / untrusted / not served / server error, in info', () => {
    expect(definitionErrorToast(api(503, { state: 'untrusted' }), 'rust', tEn, 'definition')).toEqual({ text: 'Rust features are off for this PR', tone: 'info' });
    expect(definitionErrorToast(api(503, { state: 'ready' }), 'rust', tEn, 'definition')).toEqual({ text: 'Language server error', tone: 'info' });
    expect(definitionErrorToast(api(422, { code: 'not_served', reason: 'App' }), 'swift', tEn, 'definition')).toEqual({
      text: 'Not in the Swift package the language server opened (App)',
      tone: 'info',
    });
  });

  it('keeps "Failed to resolve definition: <message>" in danger for a Rejected 422 and a 504', () => {
    expect(definitionErrorToast(api(422, { message: 'not an identifier' }), 'go', tEn, 'definition')).toEqual({
      text: 'Failed to resolve definition: not an identifier',
      tone: 'danger',
    });
    expect(definitionErrorToast(api(504, { message: 'language server timed out' }), 'go', tEn, 'definition')).toEqual({
      text: 'Failed to resolve definition: language server timed out',
      tone: 'danger',
    });
    expect(definitionErrorToast(new Error('network down'), 'go', tEn, 'definition').text).toBe('Failed to resolve definition: network down');
  });
});

describe('a click on the declaration\'s own name', () => {
  it('shows a note instead of flashing', () => {
    const target = decl({ resolved_line: 5 });
    expect(definitionStep({ ...base, data: data(target), visible: () => true, isClickSite: () => true })).toEqual({
      kind: 'drop',
      toast: { text: 'This is the definition', tone: 'info' },
    });
    expect(definitionStep({ ...base, kind: 'implementation', data: data(target), visible: () => true, isClickSite: () => true })).toEqual({
      kind: 'drop',
      toast: { text: 'This is the implementation', tone: 'info' },
    });
  });

  it('also when the rest are outside the repository', () => {
    const out = decl({ in_repo: false, path: 'x' });
    const seen = decl({ resolved_line: 4 });
    const step = definitionStep({ ...base, data: data(out, seen), visible: (t) => t === seen, isClickSite: (t) => t === seen });
    expect(step).toEqual({ kind: 'drop', toast: clickSiteToast('definition', tEn) });
  });

  it('still flashes a visible target that is not the clicked word', () => {
    expect(definitionStep({ ...base, data: data(decl({ resolved_line: 12 })), visible: () => true, isClickSite: () => false })).toEqual({ kind: 'flash', line: 12 });
  });

  it('isClickedWord takes scalar indexes on a line with emoji before the word', () => {
    // `const s = "😀😀" + greet(name);`: `greet` is UTF-16 19..24 but scalar 17..22.
    const click = { path: 'src/a.ts', line: 7, start: 17, end: 22 };
    expect(isClickedWord(decl({ resolved_char: 17 }), click)).toBe(true);
    expect(isClickedWord(decl({ resolved_char: 21 }), click)).toBe(true);
    expect(isClickedWord(decl({ resolved_char: 22 }), click)).toBe(false);
    expect(isClickedWord(decl({ resolved_char: 16 }), click)).toBe(false);
  });

  it('isClickedWord compares path, line and the character range', () => {
    const click = { path: 'src/a.ts', line: 7, start: 4, end: 9 };
    expect(isClickedWord(decl({ resolved_char: 4 }), click)).toBe(true);
    expect(isClickedWord(decl({ resolved_char: 8 }), click)).toBe(true);
    expect(isClickedWord(decl({ resolved_char: 9 }), click)).toBe(false);
    expect(isClickedWord(decl({ resolved_char: 5, resolved_line: 8 }), click)).toBe(false);
    expect(isClickedWord(decl({ resolved_char: 5, path: 'b.ts' }), click)).toBe(false);
  });
});

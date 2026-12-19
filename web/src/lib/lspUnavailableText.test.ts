import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import type { LspErrorState, LspState } from '../api/types';
import { isLspNotReadyError } from './lspStartingText';
import { errorReason, hoverReason, statusReason } from './lspUnavailableText';
import { translator } from '../i18n';

const t = translator('en');

type Lang = { enabled: boolean; state: LspState; reason: string | null };
const status = (languages: Record<string, Lang>, over: { enabled?: boolean; preparing?: boolean; worktree_unassigned?: boolean } = {}) => ({
  enabled: over.enabled ?? true,
  preparing: over.preparing,
  worktree_unassigned: over.worktree_unassigned,
  languages,
});
const lang = (state: LspState, over: Partial<Lang> = {}): Lang => ({ enabled: true, state, reason: null, ...over });
const api = (code: { status: number; state?: LspErrorState; reason?: string; code?: string; preparing?: string }) =>
  new ApiError(code.status, 'm', undefined, undefined, code.state, code.reason, code.code, code.preparing);

describe('statusReason (docs/design.md §8 「出ない理由を見せる」)', () => {
  it('is null for a ready or lazily-off server and for an unknown language', () => {
    expect(statusReason(status({ go: lang('ready') }), 'go', t)).toBeNull();
    expect(statusReason(status({ go: lang('off') }), 'go', t)).toBeNull();
    expect(statusReason(status({ go: lang('ready') }), 'rust', t)).toBeNull();
  });

  it('names the language for starting, with a spinner', () => {
    expect(statusReason(status({ typescript: lang('starting') }), 'typescript', t)).toEqual({
      text: 'TypeScript language server starting…',
      busy: true,
    });
  });

  it('says the worktree is being prepared while the status says so', () => {
    expect(statusReason(status({ go: lang('starting') }, { preparing: true }), 'go', t)).toEqual({
      text: 'Preparing worktree…',
      busy: true,
    });
  });

  it('says features are off for an untrusted session', () => {
    expect(statusReason(status({ rust: lang('untrusted') }), 'rust', t)).toEqual({
      text: 'Rust features are off for this PR',
      busy: false,
    });
  });

  it('says disabled for LSP off globally and for a language off on its own', () => {
    expect(statusReason(status({ csharp: lang('ready') }, { enabled: false }), 'csharp', t)).toEqual({
      text: 'C# language server is disabled',
      busy: false,
    });
    expect(statusReason(status({ csharp: lang('off', { enabled: false }) }), 'csharp', t)).toEqual({
      text: 'C# language server is disabled',
      busy: false,
    });
  });

  it('says failed, with the failure as the title', () => {
    expect(statusReason(status({ cpp: lang('failed', { reason: 'clangd exited' }) }), 'cpp', t)).toEqual({
      text: 'C/C++ language server failed',
      busy: false,
      title: 'clangd exited',
    });
    expect(statusReason(status({ cpp: lang('failed') }), 'cpp', t)).toEqual({ text: 'C/C++ language server failed', busy: false });
  });

  it('puts disabled before the language state', () => {
    expect(statusReason(status({ go: lang('failed', { enabled: false }) }), 'go', t)?.text).toBe('Go language server is disabled');
  });
});

describe('errorReason', () => {
  it('is null for anything that is not the server answering about a language server', () => {
    expect(errorReason(new Error('network'), 'go', t)).toBeNull();
    expect(errorReason(null, 'go', t)).toBeNull();
    expect(errorReason(api({ status: 422 }), 'go', t)).toBeNull(); // Rejected
    expect(errorReason(api({ status: 404 }), 'go', t)).toBeNull();
    expect(errorReason(api({ status: 503 }), 'go', t)).toBeNull(); // a 503 that names no state
  });

  it('names the Swift package for not_served (reason: the adopted package)', () => {
    expect(errorReason(api({ status: 422, code: 'not_served', reason: 'Packages/App' }), 'swift', t)).toEqual({
      text: 'Not in the Swift package the language server opened (Packages/App)',
      busy: false,
    });
    expect(errorReason(api({ status: 422, code: 'not_served', reason: '.' }), 'swift', t)?.text).toBe(
      'Not in the Swift package the language server opened (.)',
    );
  });

  it('names the package root when not_served carries no reason', () => {
    expect(errorReason(api({ status: 422, code: 'not_served' }), 'swift', t)?.text).toBe(
      'Not in the Swift package the language server opened (.)',
    );
  });

  it('is a plain Rejected for a 422 with another code', () => {
    expect(errorReason(api({ status: 422, code: 'rejected' }), 'swift', t)).toBeNull();
  });

  it('says timed out for a 504', () => {
    expect(errorReason(api({ status: 504 }), 'go', t)).toEqual({ text: 'Language server timed out', busy: false });
  });

  it('spins for a 503 starting, and names the worktree for a preparing one', () => {
    expect(errorReason(api({ status: 503, state: 'starting' }), 'java', t)).toEqual({
      text: 'Java language server starting…',
      busy: true,
    });
    expect(errorReason(api({ status: 503, state: 'starting', preparing: 'worktree' }), 'java', t)).toEqual({
      text: 'Preparing worktree…',
      busy: true,
    });
    expect(errorReason(api({ status: 503, state: 'ready', preparing: 'worktree' }), 'java', t)?.busy).toBe(true);
  });

  it('names the setup script for a 503 preparing "setup" (docs/design.md §39)', () => {
    expect(errorReason(api({ status: 503, state: 'starting', preparing: 'setup' }), 'java', t)).toEqual({
      text: 'Running setup script…',
      busy: true,
    });
  });

  it('says a server error for a ready 503, with the reason as the title', () => {
    expect(errorReason(api({ status: 503, state: 'ready', reason: 'broken pipe' }), 'go', t)).toEqual({
      text: 'Language server error',
      busy: false,
      title: 'broken pipe',
    });
    expect(errorReason(api({ status: 503, state: 'ready' }), 'go', t)).toEqual({ text: 'Language server error', busy: false });
  });

  it('maps failed / untrusted / off 503s to the table', () => {
    expect(errorReason(api({ status: 503, state: 'failed', reason: 'exit 1' }), 'python', t)).toEqual({
      text: 'Python language server failed',
      busy: false,
      title: 'exit 1',
    });
    expect(errorReason(api({ status: 503, state: 'untrusted' }), 'python', t)?.text).toBe('Python features are off for this PR');
  });

  it('reads a 503 off as a server starting again after its connection dropped (asked again, with a spinner)', () => {
    expect(errorReason(api({ status: 503, state: 'off', reason: 'connection closed' }), 'python', t)).toEqual({
      text: 'Python language server starting…',
      busy: true,
    });
  });
});

describe('hoverReason', () => {
  const s = status({ go: lang('untrusted') });

  it('is null without a language', () => {
    expect(hoverReason(s, null, null, t)).toBeNull();
  });

  it('reads the status when the request made no error', () => {
    expect(hoverReason(s, 'go', null, t)?.text).toBe('Go features are off for this PR');
    expect(hoverReason(undefined, 'go', null, t)).toBeNull();
    expect(hoverReason(status({ go: lang('ready') }), 'go', undefined, t)).toBeNull();
  });

  it('reads the error when the request failed, and shows nothing for a Rejected one', () => {
    expect(hoverReason(status({ go: lang('ready') }), 'go', api({ status: 504 }), t)?.text).toBe('Language server timed out');
    expect(hoverReason(status({ go: lang('starting') }), 'go', api({ status: 422 }), t)).toBeNull();
  });
});

describe('a session with no worktree (docs/design.md §42)', () => {
  it('statusReason: worktree_unassigned reads "No worktree", not busy', () => {
    expect(statusReason(status({ go: lang('off') }, { worktree_unassigned: true }), 'go', t)).toEqual({ text: 'No worktree', busy: false });
  });

  it('errorReason: a 503 unassigned reads "No worktree", not busy', () => {
    const err = api({ status: 503, state: 'unassigned', reason: 'the session has no worktree', code: 'worktree_unassigned' });
    expect(errorReason(err, 'go', t)).toEqual({ text: 'No worktree', busy: false });
  });

  it('is not a "not ready" error, so nothing asks again by itself', () => {
    expect(isLspNotReadyError(api({ status: 503, state: 'unassigned', code: 'worktree_unassigned' }))).toBe(false);
  });

  it('the preparing 503 still reads as Preparing worktree…, busy', () => {
    expect(errorReason(api({ status: 503, state: 'starting', preparing: 'worktree' }), 'go', t)).toEqual({
      text: 'Preparing worktree…',
      busy: true,
    });
  });
});

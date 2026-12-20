import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { INSTALL_HEADER } from '../api/client';
import { useAppStore } from '../store';
import {
  LSP_INSTALL_SUCCESS_FADE_MS,
  lspInstallFailureLine,
  lspInstallStatusOverride,
  lspUpdateNoteText,
  runLspInstall,
  runLspUpdate,
} from './lspInstall';
import { translator } from '../i18n';

const t = translator('en');

function resetLspInstall() {
  useAppStore.setState({ lspInstall: {} });
}

describe('lspInstallFailureLine', () => {
  it('names the timeout first, even when an exit code is also present', () => {
    expect(lspInstallFailureLine('go install golang.org/x/tools/gopls@latest', 1, true, t)).toBe(
      'go timed out',
    );
  });

  it('reports a real exit code', () => {
    expect(lspInstallFailureLine('go install golang.org/x/tools/gopls@latest', 1, false, t)).toBe(
      'go exited with status 1',
    );
  });

  it('reports that the program never started when there is neither a timeout nor an exit code', () => {
    expect(lspInstallFailureLine('npm i -g typescript', null, false, t)).toBe(
      'npm could not be started',
    );
  });
});

describe('lspInstallStatusOverride', () => {
  it('is null while idle (no state) or confirming', () => {
    expect(lspInstallStatusOverride('gopls', undefined, t)).toBeNull();
    expect(lspInstallStatusOverride('gopls', { status: 'confirm' }, t)).toBeNull();
  });

  it('names the server while running', () => {
    expect(lspInstallStatusOverride('gopls', { status: 'running' }, t)).toBe('Installing gopls');
  });

  it('names the server on success (review fix "b2" — must not fall back to too_old-shaped wording)', () => {
    expect(lspInstallStatusOverride('gopls', { status: 'success' }, t)).toBe('gopls installed');
  });

  it('names the server on failure', () => {
    const failed = { status: 'error' as const, exitCode: 1, outputTail: '', timedOut: false };
    expect(lspInstallStatusOverride('gopls', failed, t)).toBe("Couldn't install gopls");
  });
});

describe('runLspInstall', () => {
  beforeEach(resetLspInstall);
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('transitions running -> success and invalidates setup + lsp/status on ok: true', async () => {
    let capturedInit: RequestInit | undefined;
    vi.stubGlobal('fetch', async (_path: string, init?: RequestInit) => {
      capturedInit = init;
      return new Response(JSON.stringify({ ok: true, exit_code: 0, output_tail: '', timed_out: false }), {
        status: 200,
      });
    });
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const running = runLspInstall(qc, 'go');
    // Synchronously set before the fetch's own microtask resolves.
    expect(useAppStore.getState().lspInstall.go).toEqual({ status: 'running' });

    await running;

    expect(useAppStore.getState().lspInstall.go).toEqual({ status: 'success' });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['setup'] });
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ predicate: expect.any(Function) }),
    );
    // Review fix "s7": the request carries the required custom header.
    expect(capturedInit?.headers).toMatchObject(INSTALL_HEADER);
  });

  it('clears the success state on its own after LSP_INSTALL_SUCCESS_FADE_MS (review fix "b3")', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify({ ok: true, exit_code: 0, output_tail: '', timed_out: false }), {
        status: 200,
      }),
    );
    const qc = new QueryClient();

    await runLspInstall(qc, 'go');
    expect(useAppStore.getState().lspInstall.go).toEqual({ status: 'success' });

    await vi.advanceTimersByTimeAsync(LSP_INSTALL_SUCCESS_FADE_MS);
    expect(useAppStore.getState().lspInstall.go).toBeUndefined();
  });

  it('transitions to error with the response fields on ok: false', async () => {
    vi.stubGlobal('fetch', async () =>
      new Response(
        JSON.stringify({ ok: false, exit_code: 1, output_tail: 'boom\n', timed_out: false }),
        { status: 200 },
      ),
    );
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    await runLspInstall(qc, 'go');

    expect(useAppStore.getState().lspInstall.go).toEqual({
      status: 'error',
      exitCode: 1,
      outputTail: 'boom\n',
      timedOut: false,
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('transitions to a distinct error when the request itself fails (network error, review fix "s6")', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('network down');
    });
    const qc = new QueryClient();

    await runLspInstall(qc, 'typescript');

    const state = useAppStore.getState().lspInstall.typescript;
    expect(state).toEqual({
      status: 'error',
      exitCode: null,
      outputTail: '',
      timedOut: false,
      lostConnection: true,
    });
    // The raw `TypeError` message must NOT leak through as if it were the
    // install command's own output — a network failure never learned
    // whether `go`/`npm` even ran, so there is nothing tool-specific to
    // report at all (review fix "s6").
    expect(state?.status === 'error' && state.outputTail).not.toContain('network down');
  });

  it('only touches the language it was called for', async () => {
    useAppStore.getState().setLspInstallState('typescript', { status: 'confirm' });
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify({ ok: true, exit_code: 0, output_tail: '', timed_out: false }), {
        status: 200,
      }),
    );
    const qc = new QueryClient();

    await runLspInstall(qc, 'go');

    expect(useAppStore.getState().lspInstall.go).toEqual({ status: 'success' });
    expect(useAppStore.getState().lspInstall.typescript).toEqual({ status: 'confirm' });
  });
});

describe('runLspUpdate (Issue #1033)', () => {
  const UPDATE = { command: 'go install golang.org/x/tools/gopls@latest', latest: 'v0.24.0', note: null };
  beforeEach(resetLspInstall);
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('posts to /update with the install header, carries `update` through running -> success, and refetches lsp/updates', async () => {
    let path = '';
    let capturedInit: RequestInit | undefined;
    vi.stubGlobal('fetch', async (p: string, init?: RequestInit) => {
      path = p;
      capturedInit = init;
      return new Response(JSON.stringify({ ok: true, exit_code: 0, output_tail: '', timed_out: false }), { status: 200 });
    });
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const running = runLspUpdate(qc, 'go', UPDATE);
    expect(useAppStore.getState().lspInstall.go).toEqual({ status: 'running', update: UPDATE });
    await running;

    expect(path).toBe('/api/lsp/go/update');
    expect(capturedInit?.headers).toMatchObject(INSTALL_HEADER);
    expect(useAppStore.getState().lspInstall.go).toEqual({ status: 'success', update: UPDATE });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['setup'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['lspUpdates'] });
  });

  it('carries `update` into the error state, for a failed run and for a lost connection', async () => {
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify({ ok: false, exit_code: 1, output_tail: 'boom', timed_out: false }), { status: 200 }),
    );
    await runLspUpdate(new QueryClient(), 'go', UPDATE);
    expect(useAppStore.getState().lspInstall.go).toEqual({
      status: 'error',
      exitCode: 1,
      outputTail: 'boom',
      timedOut: false,
      update: UPDATE,
    });

    vi.stubGlobal('fetch', async () => {
      throw new TypeError('network down');
    });
    await runLspUpdate(new QueryClient(), 'go', UPDATE);
    expect(useAppStore.getState().lspInstall.go).toMatchObject({ status: 'error', lostConnection: true, update: UPDATE });
  });

  it('clears the success state after the fade, like an install', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify({ ok: true, exit_code: 0, output_tail: '', timed_out: false }), { status: 200 }),
    );
    await runLspUpdate(new QueryClient(), 'go', UPDATE);
    await vi.advanceTimersByTimeAsync(LSP_INSTALL_SUCCESS_FADE_MS);
    expect(useAppStore.getState().lspInstall.go).toBeUndefined();
  });

  it('leaves the install flow without `update` untouched', async () => {
    vi.stubGlobal('fetch', async () =>
      new Response(JSON.stringify({ ok: true, exit_code: 0, output_tail: '', timed_out: false }), { status: 200 }),
    );
    await runLspInstall(new QueryClient(), 'go');
    expect(useAppStore.getState().lspInstall.go).toEqual({ status: 'success' });
  });
});

describe('update wording (Issue #1033)', () => {
  const update = { command: 'x', latest: '2', note: null };
  it('words a running, finished and failed update in lspInstallStatusOverride', () => {
    expect(lspInstallStatusOverride('gopls', { status: 'confirm', update }, t)).toBeNull();
    expect(lspInstallStatusOverride('gopls', { status: 'running', update }, t)).toBe('Updating gopls');
    expect(lspInstallStatusOverride('gopls', { status: 'success', update }, t)).toBe('gopls updated');
    expect(
      lspInstallStatusOverride('gopls', { status: 'error', exitCode: 1, outputTail: '', timedOut: false, update }, t),
    ).toBe("Couldn't update gopls");
  });

  it('words the note key, and says nothing for none or an unknown one', () => {
    expect(lspUpdateNoteText('rust_toolchain', t)).toBe('rustc and cargo are updated too.');
    expect(lspUpdateNoteText('rust_toolchain', translator('ja'))).toBe('rustcとcargoも更新されます');
    expect(lspUpdateNoteText(null, t)).toBeNull();
    expect(lspUpdateNoteText('something_new', t)).toBeNull();
  });
});

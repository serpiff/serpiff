import { afterEach, describe, expect, it, vi } from 'vitest';

import { apiGet, ApiError, blobUrl, parseErrorBody, postSuggestionRun, SUGGESTIONS_HEADER } from './client';

describe('ApiError.preparing', () => {
  it('is carried from a 503 body through apiGet', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ error: 'preparing', state: 'starting', preparing: 'worktree' }), { status: 503 }),
    );
    const err = await apiGet('/x').catch((e: unknown) => e);
    vi.unstubAllGlobals();
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).preparing).toBe('worktree');
    expect((err as ApiError).state).toBe('starting');
  });
});

describe('ApiError.displayPath', () => {
  it('is carried with the code from a 409 clone_missing body through apiGet', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          JSON.stringify({ error: 'local clone not found: /h/r', code: 'clone_missing', path: '/h/r', display_path: '~/r' }),
          { status: 409 },
        ),
    );
    const err = await apiGet('/x').catch((e: unknown) => e);
    vi.unstubAllGlobals();
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('clone_missing');
    expect((err as ApiError).displayPath).toBe('~/r');
  });
});

describe('parseErrorBody', () => {
  it('extracts the line of an invalid_pattern body', () => {
    expect(parseErrorBody({ error: 'bad', code: 'invalid_pattern', line: 3 })).toMatchObject({ code: 'invalid_pattern', line: 3 });
    expect(parseErrorBody({ error: 'bad', code: 'invalid_pattern' }).line).toBeUndefined();
  });

  it('extracts the message from an ordinary { error } body', () => {
    expect(parseErrorBody({ error: 'not found' })).toEqual({
      message: 'not found',
      existingSessionId: undefined,
      existingRepoId: undefined,
    });
  });

  it('extracts existingSessionId alongside the message for a 409 SessionAlreadyExists body', () => {
    expect(
      parseErrorBody({
        error: 'a session for PR #12 already exists (session 4)',
        existing_session_id: 4,
      }),
    ).toEqual({
      message: 'a session for PR #12 already exists (session 4)',
      existingSessionId: 4,
      existingRepoId: undefined,
    });
  });

  it('ignores a non-numeric existing_session_id', () => {
    expect(parseErrorBody({ error: 'boom', existing_session_id: 'not a number' })).toEqual({
      message: 'boom',
      existingSessionId: undefined,
      existingRepoId: undefined,
    });
  });

  it('extracts existingRepoId alongside the message for a 409 RepoAlreadyRegistered body', () => {
    expect(
      parseErrorBody({
        error: 'repository already registered: /repo (repo 4)',
        existing_repo_id: 4,
      }),
    ).toEqual({
      message: 'repository already registered: /repo (repo 4)',
      existingSessionId: undefined,
      existingRepoId: 4,
    });
  });

  it('ignores a non-numeric existing_repo_id', () => {
    expect(parseErrorBody({ error: 'boom', existing_repo_id: 'not a number' })).toEqual({
      message: 'boom',
      existingSessionId: undefined,
      existingRepoId: undefined,
    });
  });

  it('returns an empty result for non-object bodies', () => {
    expect(parseErrorBody(undefined)).toEqual({});
    expect(parseErrorBody(null)).toEqual({});
    expect(parseErrorBody('a string')).toEqual({});
    expect(parseErrorBody(42)).toEqual({});
  });

  it('returns an empty result for an object with no error field', () => {
    expect(parseErrorBody({ other: 'thing' })).toEqual({});
  });

  it('extracts state and reason from a 503 lsp_unavailable body', () => {
    expect(
      parseErrorBody({
        error: 'language server unavailable (failed): gopls not found',
        state: 'failed',
        reason: 'gopls not found',
      }),
    ).toEqual({
      message: 'language server unavailable (failed): gopls not found',
      existingSessionId: undefined,
      state: 'failed',
      reason: 'gopls not found',
    });
  });

  it('extracts state with reason left undefined when reason is null', () => {
    expect(parseErrorBody({ error: 'language server unavailable (off)', state: 'off', reason: null })).toEqual({
      message: 'language server unavailable (off)',
      existingSessionId: undefined,
      state: 'off',
      reason: undefined,
    });
  });

  it('extracts a string code (Suggestions routes, docs/design.md §24) and ignores a non-string one', () => {
    expect(parseErrorBody({ error: 'stale', code: 'stale_head' }).code).toBe('stale_head');
    expect(parseErrorBody({ error: 'stale', code: 7 }).code).toBeUndefined();
    expect(parseErrorBody({ error: 'plain' }).code).toBeUndefined();
  });

  it('extracts preparing from a commit-scope 503 and ignores a non-string one (docs/design.md §28)', () => {
    expect(
      parseErrorBody({ error: 'worktree is being prepared', state: 'starting', reason: null, preparing: 'worktree' }),
    ).toMatchObject({ state: 'starting', preparing: 'worktree' });
    expect(parseErrorBody({ error: 'x', state: 'starting', preparing: true }).preparing).toBeUndefined();
    expect(parseErrorBody({ error: 'x', state: 'starting' }).preparing).toBeUndefined();
  });

  it('ignores a non-string state', () => {
    expect(parseErrorBody({ error: 'boom', state: 503 })).toEqual({
      message: 'boom',
      existingSessionId: undefined,
      state: undefined,
      reason: undefined,
    });
  });
});

// docs/design.md §20 "検索": `apiGet`'s optional `signal` — threaded from a
// TanStack `queryFn`'s own context (`useAllDiffs`) into `fetch` itself, so a
// superseded fetch (a push landing mid-request) actually aborts instead of
// running to completion and letting a caller's own side effect
// (`seedDiffCaches`) act on stale data.
describe('apiGet signal', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('passes the given signal through to fetch', async () => {
    const controller = new AbortController();
    let capturedInit: RequestInit | undefined;
    vi.stubGlobal('fetch', async (_path: string, init?: RequestInit) => {
      capturedInit = init;
      return new Response('{}', { status: 200 });
    });

    await apiGet('/api/x', controller.signal);

    expect(capturedInit?.signal).toBe(controller.signal);
  });

  it('omits signal from the fetch init when none is given', async () => {
    let capturedInit: RequestInit | undefined;
    vi.stubGlobal('fetch', async (_path: string, init?: RequestInit) => {
      capturedInit = init;
      return new Response('{}', { status: 200 });
    });

    await apiGet('/api/x');

    expect(capturedInit?.signal).toBeUndefined();
  });

  it('rejects (never resolves the JSON) when fetch itself throws for an aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal('fetch', async (_path: string, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      return new Response('{}', { status: 200 });
    });

    await expect(apiGet('/api/x', controller.signal)).rejects.toThrow();
  });
});

describe('suggestions requests (Issue #347)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('postSuggestionRun sends the X-Serpiff-Suggestions header', async () => {
    let capturedInit: RequestInit | undefined;
    vi.stubGlobal('fetch', async (_path: string, init?: RequestInit) => {
      capturedInit = init;
      return new Response('{"run_id":3}', { status: 202 });
    });
    await expect(postSuggestionRun(1, { preset: 'review_en', model: 'opus' })).resolves.toEqual({ run_id: 3 });
    expect(capturedInit?.headers).toMatchObject(SUGGESTIONS_HEADER);
  });

  it('an error body with a code becomes ApiError.code', async () => {
    vi.stubGlobal(
      'fetch',
      async () => new Response('{"error":"already","code":"already_accepted"}', { status: 409 }),
    );
    await expect(apiGet('/api/x')).rejects.toMatchObject({ status: 409, code: 'already_accepted' });
  });
});

describe('ApiError', () => {
  it('carries status and message, with existingSessionId undefined by default', () => {
    const err = new ApiError(404, 'not found');
    expect(err.status).toBe(404);
    expect(err.message).toBe('not found');
    expect(err.existingSessionId).toBeUndefined();
  });

  it('carries existingSessionId when given', () => {
    const err = new ApiError(409, 'a session for PR #12 already exists (session 4)', 4);
    expect(err.status).toBe(409);
    expect(err.existingSessionId).toBe(4);
  });

  it('carries existingRepoId when given', () => {
    const err = new ApiError(409, 'repository already registered: /repo (repo 4)', undefined, 4);
    expect(err.status).toBe(409);
    expect(err.existingRepoId).toBe(4);
    expect(err.existingSessionId).toBeUndefined();
  });

  it('carries state and reason when given, for a 503 lsp/* response', () => {
    const err = new ApiError(
      503,
      'language server unavailable (failed): gopls not found',
      undefined,
      undefined,
      'failed',
      'gopls not found',
    );
    expect(err.status).toBe(503);
    expect(err.state).toBe('failed');
    expect(err.reason).toBe('gopls not found');
  });

  it('carries code when given', () => {
    const err = new ApiError(409, 'stale', undefined, undefined, undefined, undefined, 'stale_head');
    expect(err.code).toBe('stale_head');
    expect(new ApiError(409, 'x').code).toBeUndefined();
  });

  it('leaves state and reason undefined by default', () => {
    const err = new ApiError(500, 'boom');
    expect(err.state).toBeUndefined();
    expect(err.reason).toBeUndefined();
  });
});

// `blobUrl` reads `token.ts`'s `getToken()`, which reads the global
// `sessionStorage` — undefined in this suite's `node` test environment
// (vite.config.ts) unless a test stubs it, same "no token captured" state
// a plain `serpiffd serve` leaves the real app in. Tests that need a
// token present stub `sessionStorage` (same fake `token.test.ts` uses) and
// `vi.resetModules()` first, since `token.ts` keeps a module-level
// fallback that must not leak between cases.
describe('blobUrl', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('builds a plain base/head blob URL with no query params when there is no token or v', () => {
    expect(blobUrl(4, 'base', 'src/main.rs')).toBe('/api/sessions/4/blob/base/src/main.rs');
    expect(blobUrl(4, 'head', 'src/main.rs')).toBe('/api/sessions/4/blob/head/src/main.rs');
    // A commit's blobs (docs/design.md §28): base = the first parent, head = the commit.
    const sha = 'a'.repeat(40);
    expect(blobUrl(4, 'base', 'a.png', undefined, sha)).toBe(`/api/sessions/4/commits/${sha}/blob/parent/a.png`);
    expect(blobUrl(4, 'head', 'a b.png', 'v1', sha)).toBe(`/api/sessions/4/commits/${sha}/blob/commit/a%20b.png?v=v1`);
  });

  it('adds ?v=<head_sha> for cache-busting when v is given', () => {
    expect(blobUrl(4, 'head', 'icon.png', 'abc123')).toBe('/api/sessions/4/blob/head/icon.png?v=abc123');
  });

  it('keeps a literal / as a path separator but percent-encodes each segment', () => {
    expect(blobUrl(4, 'head', 'docs/images/snake mark.png')).toBe(
      '/api/sessions/4/blob/head/docs/images/snake%20mark.png',
    );
  });

  it('percent-encodes a # within a segment', () => {
    expect(blobUrl(4, 'head', 'assets/issue#108.png')).toBe('/api/sessions/4/blob/head/assets/issue%23108.png');
  });

  it('percent-encodes unicode characters', () => {
    expect(blobUrl(4, 'head', '画像/ロゴ.svg')).toBe(
      `/api/sessions/4/blob/head/${encodeURIComponent('画像')}/${encodeURIComponent('ロゴ.svg')}`,
    );
  });

  it('encodes a nested path one segment at a time, same as encodePathSegments', () => {
    expect(blobUrl(4, 'base', 'a/b c/d#e.svg')).toBe('/api/sessions/4/blob/base/a/b%20c/d%23e.svg');
  });

  it('includes the startup token as a query param when one is set, alongside v', async () => {
    const data = new Map<string, string>([['serpiff-token', 'tok123']]);
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => (data.has(key) ? data.get(key)! : null),
    });
    vi.resetModules();
    const { blobUrl: freshBlobUrl } = await import('./client');

    expect(freshBlobUrl(4, 'head', 'icon.png', 'abc123')).toBe(
      '/api/sessions/4/blob/head/icon.png?token=tok123&v=abc123',
    );
  });
});

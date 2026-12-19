// Keeps `REMOTE_ALLOWED` (lib/remoteAccess.ts) equal to the server's allowlist, and the capability table's APIs real (docs/design.md §94):
// reads the Rust source and extracts the `.route("…", get(…).post(…))` calls.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { CAPABILITIES } from './capabilities';
import { patternToRegExp, REMOTE_ALLOWED, REMOTE_FORBIDDEN } from './remoteAccess';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const modRs = read('../../../crates/server/src/routes/mod.rs');
const remoteRs = read('../../../crates/server/src/remote.rs');
const serverFileRs = read('../../../crates/core/src/server_file.rs');

/** `pub const NAME: &str = "…";` of `crates/core/src/server_file.rs`, which `.route(serpiff_core::server_file::NAME, …)` names. */
const CONSTS = new Map([...serverFileRs.matchAll(/pub const (\w+): &str = "([^"]+)";/g)].map((m) => [m[1], m[2]] as const));
/** The paths a `.route(` may name by constant: bare (imported) or through `serpiff_core::server_file::`; any other qualifier is not this file's. */
const CONST_QUALIFIERS = new Set(['', 'serpiff_core::server_file::', 'server_file::']);

/** The text of `fn <name>` up to the closing `}` at the start of a line. */
function fnBody(src: string, name: string): string {
  const start = src.search(new RegExp(`fn ${name}\\(`));
  expect(start, `fn ${name} not found`).toBeGreaterThanOrEqual(0);
  const end = src.indexOf('\n}\n', start);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

/** `[METHOD, pattern]` of every `.route(path, get(..).post(..))` in the body (`path` a literal or a `server_file` constant); the `any(...)`
 * catch-all is dropped. `unresolved` counts the `.route(` calls whose path could not be read. */
function extractRoutes(body: string): { routes: [string, string][]; unresolved: number } {
  const routes: [string, string][] = [];
  let unresolved = 0;
  const re = /\.route\(\s*(?:"([^"]+)"|((?:\w+::)*)(\w+))\s*,/g;
  for (let m = re.exec(body); m !== null; m = re.exec(body)) {
    const pathValue = m[1] ?? (CONST_QUALIFIERS.has(m[2] ?? '') ? CONSTS.get(m[3]) : undefined);
    // The argument list runs to the matching `)`.
    let depth = 1;
    let i = m.index + m[0].length;
    const from = i;
    for (; i < body.length && depth > 0; i++) {
      if (body[i] === '(') depth++;
      else if (body[i] === ')') depth--;
    }
    if (pathValue === undefined) {
      unresolved++;
      continue;
    }
    const args = body.slice(from, i - 1);
    for (const h of args.matchAll(/(?:axum::routing::|(?<![\w:]))(get|post|put|patch|delete)\(/g)) routes.push([h[1].toUpperCase(), pathValue]);
  }
  return { routes, unresolved };
}

const key = ([m, p]: readonly [string, string]) => `${m} ${p}`;

describe('REMOTE_ALLOWED and the server', () => {
  const parsed = extractRoutes(fnBody(modRs, 'remote_router'));
  const routes = parsed.routes;
  const pair = /const PAIR_PATH: &str = "([^"]+)"/.exec(remoteRs);

  it('parses the Rust source (a broken parser would pass the comparison vacuously)', () => {
    expect(parsed.unresolved).toBe(0);
    expect(routes.length).toBeGreaterThan(40);
    expect(pair).not.toBeNull();
    expect(routes).toContainEqual(['GET', '/api/sessions/{id}/diffs']);
    expect(routes).toContainEqual(['PATCH', '/api/sessions/{id}/comments/{comment_id}']);
    expect(routes.some(([, p]) => p === '/api/{*rest}')).toBe(false);
  });

  it('leaves nothing unparsed: every .route( is counted, and nothing is merged or nested in', () => {
    const body = fnBody(modRs, 'remote_router');
    const calls = (body.match(/\.route\(/g) ?? []).length;
    const paths = new Set(routes.map(([, p]) => p));
    const forbidden = [...body.matchAll(/\.route\(\s*"([^"]+)"\s*,\s*any\(remote::forbidden\)\s*\)/g)].map((m) => m[1]).filter((p) => p !== '/api/{*rest}');
    expect([...forbidden].sort()).toEqual([...REMOTE_FORBIDDEN].sort()); // routes refused on purpose (none now)
    expect(calls).toBe(paths.size + forbidden.length + 1); // + the `/api/{*rest}` catch-all
    expect(body).not.toMatch(/\.(merge|nest)\(/);
    const withPair = fnBody(remoteRs, 'router_with');
    expect((withPair.match(/\.route\(/g) ?? []).length).toBe(1); // PAIR_PATH only
    expect(withPair).toMatch(/\.route\(PAIR_PATH,/);
  });

  it('is the same set as remote_router() plus POST on PAIR_PATH', () => {
    const server = new Set([...routes, ['POST', pair?.[1] ?? '']].map((r) => key(r as [string, string])));
    const web = new Set(REMOTE_ALLOWED.map(key));
    expect([...server].filter((r) => !web.has(r)).sort()).toEqual([]);
    expect([...web].filter((r) => !server.has(r)).sort()).toEqual([]);
  });
});

describe('the capability table and the server\'s router()', () => {
  const parsed = extractRoutes(fnBody(modRs, 'router'));
  const routes = parsed.routes;

  it('parses router(), every .route( path included', () => {
    expect(parsed.unresolved).toBe(0);
    expect(CONSTS.get('CLI_ERRORS_PATH')).toBe('/api/cli-errors');
    expect(routes.length).toBeGreaterThan(150);
  });

  it('only lists requests that match a route there', () => {
    const compiled = routes.map(([m, p]) => [m, patternToRegExp(p)] as const);
    const missing: string[] = [];
    for (const [name, c] of Object.entries(CAPABILITIES)) {
      for (const { method, path } of c.api) {
        const pathname = path.replace(/\?.*$/, '');
        if (!compiled.some(([m, re]) => m === method && re.test(pathname))) missing.push(`${name}: ${method} ${path}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

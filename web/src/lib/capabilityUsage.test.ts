// Every key of the capability table is asked for by some component (docs/design.md §94): a key nobody asks is a decision that is not made.

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CAPABILITIES } from './capabilities';

const SRC = fileURLToPath(new URL('..', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.tsx?$/.test(e.name) && !/\.(test|stories)\./.test(e.name) && e.name !== 'capabilities.ts' ? [p] : [];
  });
}

describe('the capability table', () => {
  it('has every key used by a useCan(\'key\') or can(\'key\' outside tests and stories', () => {
    // Comment lines do not count: a key named only in a comment is not asked.
    const text = sources(SRC)
      .map((p) => readFileSync(p, 'utf8'))
      .join('\n')
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n');
    const unused = Object.keys(CAPABILITIES).filter((key) => !new RegExp(`(?:useCan|\\bcan)\\(\\s*'${key}'`).test(text));
    expect(unused).toEqual([]);
  });
});

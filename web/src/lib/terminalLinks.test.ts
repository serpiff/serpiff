import { describe, expect, it, vi } from 'vitest';

import { followTerminalLink, TERMINAL_URL_REGEX } from './terminalLinks';

function run(metaKey: boolean, uri: string, button = 0, detail = 1) {
  const follow = vi.fn();
  followTerminalLink({ metaKey, button, detail }, uri, follow);
  return follow;
}

describe('followTerminalLink', () => {
  it('follows an http/https URL on a Cmd+click', () => {
    expect(run(true, 'https://example.com/a?b=1').mock.calls).toEqual([['https://example.com/a?b=1']]);
    expect(run(true, 'http://localhost:3000').mock.calls).toEqual([['http://localhost:3000']]);
  });

  it('does nothing on a plain click', () => {
    expect(run(false, 'https://example.com')).not.toHaveBeenCalled();
  });

  it('ignores a right or middle click and the second click of a double click', () => {
    expect(run(true, 'https://example.com', 2)).not.toHaveBeenCalled();
    expect(run(true, 'https://example.com', 1)).not.toHaveBeenCalled();
    expect(run(true, 'https://example.com', 0, 2)).not.toHaveBeenCalled();
  });

  it('ignores other schemes and unparsable text', () => {
    expect(run(true, 'file:///etc/passwd')).not.toHaveBeenCalled();
    expect(run(true, 'javascript:alert(1)')).not.toHaveBeenCalled();
    expect(run(true, 'not a url')).not.toHaveBeenCalled();
  });
});

describe('TERMINAL_URL_REGEX', () => {
  const match = (text: string) => TERMINAL_URL_REGEX.exec(text)?.[0];

  it('stops at non-ASCII characters', () => {
    expect(match('（https://github.com/a/b/pull/1）')).toBe('https://github.com/a/b/pull/1');
    expect(match('PRはhttps://x.com/a/1です。')).toBe('https://x.com/a/1');
    expect(match('「https://x.com/a」')).toBe('https://x.com/a');
    expect(match('https://x.com/a、次')).toBe('https://x.com/a');
  });

  it('still drops trailing ASCII punctuation and brackets', () => {
    expect(match('see https://x.com/a.')).toBe('https://x.com/a');
    expect(match('(https://x.com/a)')).toBe('https://x.com/a');
    expect(match('https://x.com/a?b=1&c=2, ok')).toBe('https://x.com/a?b=1&c=2');
  });
});

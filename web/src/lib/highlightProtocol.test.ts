import { describe, expect, it } from 'vitest';

import { slimTokens } from './highlightProtocol';

describe('slimTokens', () => {
  it('keeps only content/color/fontStyle, dropping every other field', () => {
    const raw = [
      [
        { content: 'const', color: '#ff0000', fontStyle: 1, offset: 0, type: 1 },
        { content: ' x', offset: 5, explanation: [] },
      ],
    ];
    expect(slimTokens(raw)).toEqual([
      [
        { content: 'const', color: '#ff0000', fontStyle: 1 },
        { content: ' x' },
      ],
    ]);
  });

  it('omits color/fontStyle keys entirely when absent, rather than setting them to undefined', () => {
    const [[token]] = slimTokens([[{ content: 'x' }]]);
    expect(Object.keys(token)).toEqual(['content']);
  });

  it('preserves line and token order, including empty lines', () => {
    const raw = [[{ content: 'a', offset: 0 }], [], [{ content: 'b', offset: 0 }, { content: 'c', offset: 1 }]];
    expect(slimTokens(raw)).toEqual([[{ content: 'a' }], [], [{ content: 'b' }, { content: 'c' }]]);
  });

  it('handles an empty token stream', () => {
    expect(slimTokens([])).toEqual([]);
  });

  it('treats a falsy but defined color/fontStyle (e.g. fontStyle 0) as present', () => {
    // fontStyle 0 means "no style" in Shiki's encoding, but it's still a
    // real, present value — must survive, not be dropped as if absent.
    const [[token]] = slimTokens([[{ content: 'x', fontStyle: 0 }]]);
    expect(token).toEqual({ content: 'x', fontStyle: 0 });
  });
});

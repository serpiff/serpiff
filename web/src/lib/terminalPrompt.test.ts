import { describe, expect, it } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import { realignSequence, trackPrompt } from './terminalPrompt';

describe('realignSequence', () => {
  it('goes up by the rows rewrapping added, down by the rows it removed', () => {
    expect(realignSequence(1, 2)).toBe('\x1b[1A');
    expect(realignSequence(1, 4)).toBe('\x1b[3A');
    expect(realignSequence(3, 1)).toBe('\n\n');
    expect(realignSequence(2, 2)).toBe('');
  });
});

/** Just what `trackPrompt` touches: the OSC 133 handler, a marker whose line the
 * test moves like a rewrap would, the cursor's row and the writes. */
function fakeTerm() {
  let handler: ((data: string) => boolean) | null = null;
  const marker = { line: 0, isDisposed: false, dispose() { this.isDisposed = true; } };
  const t = {
    written: [] as string[],
    marker,
    buffer: { active: { baseY: 0, cursorY: 0 } },
    parser: {
      registerOscHandler: (_id: number, h: (data: string) => boolean) => {
        handler = h;
        return { dispose() {} };
      },
    },
    registerMarker: () => {
      marker.line = t.buffer.active.cursorY;
      marker.isDisposed = false;
      return marker;
    },
    write: (s: string) => t.written.push(s),
    osc: (data: string) => handler?.(data),
  };
  return t;
}

describe('trackPrompt', () => {
  it('puts the cursor back on the row the shell counts from when the prompt rewrapped', () => {
    const t = fakeTerm();
    const p = trackPrompt(t as unknown as Terminal);
    t.buffer.active.cursorY = 5;
    t.osc('A'); // the prompt starts on row 5
    t.buffer.active.cursorY = 6; // its second line: the cursor is 1 row below the start
    t.osc('B');
    p.beforeResize();
    t.buffer.active.cursorY = 7; // narrower: the first line now takes 2 rows
    p.afterResize();
    expect(t.written).toEqual(['\x1b[1A']);
  });

  it('leaves a running command alone, and a shell that never marks its prompt', () => {
    const t = fakeTerm();
    const p = trackPrompt(t as unknown as Terminal);
    p.beforeResize();
    t.buffer.active.cursorY = 3;
    p.afterResize();
    t.osc('A');
    t.osc('B');
    t.osc('C'); // a command runs: it draws its own screen
    p.beforeResize();
    t.buffer.active.cursorY = 9;
    p.afterResize();
    expect(t.written).toEqual([]);
  });

  it('does nothing once the prompt\'s row left the scrollback', () => {
    const t = fakeTerm();
    const p = trackPrompt(t as unknown as Terminal);
    t.osc('A');
    t.osc('B');
    p.beforeResize();
    t.marker.isDisposed = true;
    t.buffer.active.cursorY = 2;
    p.afterResize();
    expect(t.written).toEqual([]);
  });
});

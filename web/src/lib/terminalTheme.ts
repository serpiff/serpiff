// xterm.js colors for the terminal panel (docs/design.md §27 "画面"). The
// background, foreground, cursor and selection follow the app's own tokens
// (`index.css`), so the panel matches the chrome around it in both themes;
// the 16 ANSI colors are fixed per theme (xterm's defaults are tuned for a
// dark background and wash out on white — yellow, white and bright white
// nearly vanish).

import type { Theme } from './highlighter';

/** The app tokens the terminal reads (resolved CSS values). */
export interface TerminalTokens {
  background: string;
  foreground: string;
  cursor: string;
  selection: string;
}

/** `ITheme` of `@xterm/xterm`, as a plain record (this module must not pull
 * xterm into the main chunk, even for its types). */
export type TerminalPalette = Record<string, string>;

const ANSI_LIGHT = {
  black: '#24292f',
  red: '#cf222e',
  green: '#116329',
  yellow: '#7d4e00',
  blue: '#0969da',
  magenta: '#8250df',
  cyan: '#1b7c83',
  white: '#6e7781',
  brightBlack: '#57606a',
  brightRed: '#a40e26',
  brightGreen: '#1a7f37',
  brightYellow: '#633c01',
  brightBlue: '#218bff',
  brightMagenta: '#a475f9',
  brightCyan: '#3192aa',
  brightWhite: '#8c959f',
};

const ANSI_DARK = {
  black: '#484f58',
  red: '#ff7b72',
  green: '#3fb950',
  yellow: '#d29922',
  blue: '#58a6ff',
  magenta: '#bc8cff',
  cyan: '#39c5cf',
  white: '#b1bac4',
  brightBlack: '#6e7681',
  brightRed: '#ffa198',
  brightGreen: '#56d364',
  brightYellow: '#e3b341',
  brightBlue: '#79c0ff',
  brightMagenta: '#d2a8ff',
  brightCyan: '#56d4dd',
  brightWhite: '#f0f6fc',
};

export function terminalPalette(theme: Theme, tokens: TerminalTokens): TerminalPalette {
  return {
    background: tokens.background,
    foreground: tokens.foreground,
    cursor: tokens.cursor,
    cursorAccent: tokens.background,
    selectionBackground: tokens.selection,
    ...(theme === 'dark' ? ANSI_DARK : ANSI_LIGHT),
  };
}

import { useAppStore } from '../../store';

/** Which mode's terminal state a `TerminalPanel` / `TerminalToggle` reads and writes: the Review
 * mode's (`terminalOpen`, `terminalHeight`) or the Develop mode's own (docs/design.md §59 「ターミナル」). */
export type TerminalScope = 'review' | 'develop';

/** The open flag and the height of one scope's terminal, with their setters. */
export function useTerminalScope(scope: TerminalScope) {
  const develop = scope === 'develop';
  const open = useAppStore((s) => (develop ? s.developTerminalOpen : s.terminalOpen));
  const setOpen = useAppStore((s) => (develop ? s.setDevelopTerminalOpen : s.setTerminalOpen));
  const height = useAppStore((s) => (develop ? s.developTerminalHeight : s.terminalHeight));
  const setHeight = useAppStore((s) => (develop ? s.setDevelopTerminalHeight : s.setTerminalHeight));
  return { open, setOpen, height, setHeight };
}

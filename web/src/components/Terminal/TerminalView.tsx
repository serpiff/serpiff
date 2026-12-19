// The xterm.js half of the terminal panel (docs/design.md §27). Imported only
// through `TerminalPanel`'s dynamic `import()`, so xterm and its CSS are a
// chunk of their own that is fetched the first time the panel opens.

import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';

import {
  decideInput,
  decideReconnect,
  encodeBinaryInput,
  encodeInput,
  exitedLine,
  FIRST_INPUT_MAX_WAIT_MS,
  FIRST_INPUT_QUIET_MS,
  isTerminalToggleShortcut,
  isReleasedClose,
  isReplayedControl,
  RELEASED_REASON,
  shouldRecheckLayout,
  terminalShortcut,
  parseTerminalControl,
  RESTART_MESSAGE,
  resizeMessage,
  shouldSendResize,
  terminalUrl,
} from '../../lib/terminalConnection';
import { currentT } from '../../i18n';
import { trackPrompt } from '../../lib/terminalPrompt';
import { terminalPalette } from '../../lib/terminalTheme';
import { useTheme } from '../../lib/theme';
import { followExternalLink } from '../../lib/externalLinkClick';
import { followTerminalLink, TERMINAL_URL_REGEX } from '../../lib/terminalLinks';
import { installOverlappingInputFix } from '../../lib/xtermOverlappingInput';
import type { FirstInput } from './TerminalPanes';
import { TerminalNotice, type TerminalNoticeState } from './TerminalNotice';
import styles from './TerminalView.module.css';

interface Props {
  sessionId: number;
  /** The shell of the layout this pane is (docs/design.md §27 「タブと分割」). */
  shellId: string;
  token: string;
  /** This pane is the tab's focused one: it takes the keyboard when it turns true (and on mount). */
  focused?: boolean;
  /** The user put the keyboard in this pane (a click or a key). */
  onFocus?: () => void;
  /** The shell's title (OSC 0 / 2), for the tab's name. */
  onTitle?: (title: string) => void;
  /** After a close, before reconnecting: whether the shell is still in the layout. The panel
   * fetches the layout again; `false` means the pane is going away, so nothing reconnects. */
  checkShell?: () => Promise<boolean>;
  /** The first connect waits for this: a pane made by a split or a new tab must not connect before
   * the PUT that adds its shell has landed (the server answers 404, which shows as a drop). */
  whenReady?: () => Promise<void>;
  /** Asked once, as the focused pane mounts: whether to take the keyboard. True only right after the
   * panel opened or for the user's own action (a tab, [+], [⫿]); a remount caused by a layout read
   * again (another window's PUT, a swap of the slot) must not steal the focus. Without it: yes. */
  takeInitialFocus?: () => boolean;
  /** The slot was given to another session (1011), or a connection opened again after that (false). */
  onReleased?: (released: boolean) => void;
  /** Mounted after the slot was taken away: no automatic connect, the pane says why and waits for a
   * click (which connects with `open=1`, like the 1011 it replaces). Read once, at mount. */
  waitForClick?: boolean;
  /** What to type first (docs/design.md §47, a new tab that runs `claude auth login`): looked at when a
   * connection has replayed, consumed when it is typed or dropped (so a reconnect does not type it
   * again); a pane that goes away before leaves it for the next one. */
  firstInput?: FirstInput;
}

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function currentPalette(theme: 'light' | 'dark') {
  return terminalPalette(theme, {
    background: cssVar('--bg'),
    foreground: cssVar('--text'),
    cursor: cssVar('--accent'),
    selection: cssVar('--selected-bg'),
  });
}

/**
 * One xterm bound to one shell's terminal WebSocket. Mount it with
 * `key={sessionId + shellId}`: switching sessions or tabs builds a new xterm
 * and a new connection (the server replays the shell's recent output on
 * connect, so the screen comes back).
 */
export function TerminalView({
  sessionId,
  shellId,
  token,
  focused = true,
  onFocus,
  onTitle,
  checkShell,
  whenReady,
  takeInitialFocus,
  onReleased,
  waitForClick = false,
  firstInput,
}: Props) {
  const theme = useTheme();
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const themeRef = useRef(theme);
  const reconnectRef = useRef<(() => void) | null>(null);
  const [notice, setNotice] = useState<TerminalNoticeState | null>(null);
  // Read by the connection's callbacks, which live as long as the xterm does.
  const focusedRef = useRef(focused);
  const onFocusRef = useRef(onFocus);
  const onTitleRef = useRef(onTitle);
  const checkShellRef = useRef(checkShell);
  const whenReadyRef = useRef(whenReady);
  const takeInitialFocusRef = useRef(takeInitialFocus);
  const onReleasedRef = useRef(onReleased);
  const waitForClickRef = useRef(waitForClick);
  const firstInputRef = useRef(firstInput);
  // The `focused` effect below must not focus on mount (the mount decides that itself).
  const prevFocused = useRef(focused);
  useEffect(() => {
    takeInitialFocusRef.current = takeInitialFocus;
    onReleasedRef.current = onReleased;
    onFocusRef.current = onFocus;
    onTitleRef.current = onTitle;
    checkShellRef.current = checkShell;
    whenReadyRef.current = whenReady;
    firstInputRef.current = firstInput;
  });

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;

    // URLs in the output (web-links addon) and OSC 8 hyperlinks (`linkHandler`, replacing xterm's confirm +
    // window.open) both open on Cmd+click only (docs/design.md §27, #1495).
    const openLink = (event: MouseEvent, uri: string) => followTerminalLink(event, uri, followExternalLink);
    const term = new Terminal({
      linkHandler: { activate: openLink },
      fontFamily: cssVar('--font-mono'),
      fontSize: 12,
      cursorBlink: true,
      scrollback: 5000,
      theme: currentPalette(themeRef.current),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon(openLink, { urlRegex: TERMINAL_URL_REGEX }));
    term.open(container);
    // macOS の IME で次のキーの入力が落ちる xterm の不具合の回避（docs/design.md §27、#1150）。xterm の listener より
    // 後に登録する必要があるので `term.open` の後で呼ぶ。
    const overlappingInput = installOverlappingInputFix(term);
    termRef.current = term;
    // `Ctrl+\`` toggles the panel even from here: xterm would otherwise take
    // the keystroke (it sends NUL) before the window's listener sees a
    // chance to matter. Returning false makes xterm skip the event; it still
    // bubbles to `App.tsx`'s window listener. The tab and split keys
    // (`terminalShortcut`) are the same.
    term.attachCustomKeyEventHandler((e) => !isTerminalToggleShortcut(e) && terminalShortcut(e) === null);
    const titleSub = term.onTitleChange((title) => onTitleRef.current?.(title));
    // A width change would leave the top of a multi-line prompt behind (`trackPrompt`).
    const prompt = trackPrompt(term);
    // `focusin` bubbles from xterm's textarea: a click or a key anywhere in the pane.
    const handleFocusIn = () => onFocusRef.current?.();
    container.addEventListener('focusin', handleFocusIn);

    let disposed = false;
    // A connect was made (by the start below or by a click on the notice).
    let started = false;
    let socket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let openedAt: number | null = null;
    let lastSize: { cols: number; rows: number } | null = null;
    // The shell ended and the server said so: only Enter does anything.
    let exited = false;
    // From the start of a connection until the server's `replayed`: its
    // kept output is being replayed. Input is off then (`disableStdin`), so
    // the answers xterm gives to the old output's queries (DA, DSR, …) are
    // not typed into the live shell.
    let replaying = false;
    function setReplaying(on: boolean) {
      replaying = on;
      term.options.disableStdin = on;
    }

    // The first input (§47): typed when the shell's startup is quiet. It is only looked at here and
    // consumed when typed (or dropped: an ended shell would restart on it, and much later), so a pane
    // that goes away while waiting leaves it for the next pane of the shell.
    let firstArmed = false;
    let onFirstOutput: (() => void) | null = null;
    let firstQuietTimer: ReturnType<typeof setTimeout> | undefined;
    let firstMaxTimer: ReturnType<typeof setTimeout> | undefined;
    function disarmFirstInput() {
      firstArmed = false;
      onFirstOutput = null;
      clearTimeout(firstQuietTimer);
      clearTimeout(firstMaxTimer);
    }
    function armFirstInput(sock: WebSocket) {
      disarmFirstInput();
      if (exited) {
        firstInputRef.current?.consume();
        return;
      }
      if (firstInputRef.current?.peek() == null) return;
      firstArmed = true;
      const fire = () => {
        disarmFirstInput();
        if (exited) {
          firstInputRef.current?.consume();
          return;
        }
        const text = firstInputRef.current?.peek();
        if (disposed || socket !== sock || replaying || text == null) return;
        firstInputRef.current?.consume();
        send(encodeInput(text));
      };
      firstMaxTimer = setTimeout(fire, FIRST_INPUT_MAX_WAIT_MS);
      // Output after this point (the prompt) starts the quiet timer; each further chunk restarts it.
      onFirstOutput = () => {
        clearTimeout(firstQuietTimer);
        firstQuietTimer = setTimeout(fire, FIRST_INPUT_QUIET_MS);
      };
    }
    function send(data: string | Uint8Array<ArrayBuffer>) {
      if (socket !== null && socket.readyState === WebSocket.OPEN) socket.send(data);
    }

    function sendResize() {
      if (!shouldSendResize(lastSize, term.cols, term.rows)) return;
      lastSize = { cols: term.cols, rows: term.rows };
      send(resizeMessage(term.cols, term.rows));
    }

    function fitNow() {
      // A hidden or zero-sized container cannot be measured (fit throws or
      // proposes nothing); the next ResizeObserver tick tries again.
      prompt.beforeResize();
      try {
        fit.fit();
      } catch {
        // ignored — see above
      }
      // After xterm rewrapped and the resize went out (`onResize`), before the shell's redraw comes back.
      prompt.afterResize();
    }

    // `open`: the connect is the reader's click (§42; see `terminalUrl`). The first connect, a mount
    // caused by a status change and the retry timer's are plain.
    function connect(open = false) {
      if (disposed) return;
      started = true;
      const sock = new WebSocket(terminalUrl(sessionId, shellId, token, location, open));
      sock.binaryType = 'arraybuffer';
      socket = sock;
      sock.onopen = () => {
        if (disposed || socket !== sock) return;
        openedAt = Date.now();
        onReleasedRef.current?.(false);
        exited = false;
        lastSize = null;
        setNotice(null);
        // The server replays its kept output on every connect — start from a
        // clean screen so a reconnect does not print it twice. Through the
        // write queue (RIS), not `term.reset()`: reset does not drain what is
        // still queued, which would then print after the clear.
        setReplaying(true);
        term.write('\x1bc');
        fitNow();
        sendResize();
      };
      sock.onmessage = (ev: MessageEvent<string | ArrayBuffer>) => {
        if (disposed || socket !== sock) return;
        if (typeof ev.data === 'string') {
          if (isReplayedControl(ev.data)) {
            setNotice(null);
            // Writes are asynchronous: input stays off until the parser has
            // processed everything written so far (and so has answered it).
            term.write('', () => {
              if (disposed || socket !== sock) return;
              setReplaying(false);
              armFirstInput(sock);
            });
            return;
          }
          const control = parseTerminalControl(ev.data);
          if (control?.type === 'preparing') {
            // The server waits for the worktree assignment before it starts the shell (§42).
            setNotice({ kind: 'preparing' });
          } else if (control !== null) {
            exited = true;
            // Waiting to type: the shell ended, and a restart (Enter) must not get the command.
            disarmFirstInput();
            firstInputRef.current?.consume();
            term.write(`\r\n\x1b[2m${exitedLine(control.code, currentT())}\x1b[0m\r\n`);
          }
          return;
        }
        setNotice((n) => (n?.kind === 'preparing' ? null : n));
        term.write(new Uint8Array(ev.data));
        if (firstArmed) onFirstOutput?.();
      };
      sock.onclose = (ev) => {
        if (disposed || socket !== sock) return;
        socket = null;
        disarmFirstInput();
        const openMs = openedAt === null ? null : Date.now() - openedAt;
        openedAt = null;
        if (isReleasedClose(ev.code, ev.reason)) onReleasedRef.current?.(true);
        const decision = decideReconnect(ev.code, ev.reason, attempt, openMs);
        const settle = () => {
          if (decision.action === 'retry') {
            attempt = decision.attempt;
            setNotice({ kind: 'reconnecting', attempt, delayMs: decision.delayMs });
            retryTimer = setTimeout(() => connect(false), decision.delayMs);
          } else {
            attempt = 0;
            setNotice({ kind: 'disconnected', disconnect: decision.disconnect });
          }
        };
        const recheck = checkShellRef.current;
        if (recheck === undefined || !shouldRecheckLayout(ev.code)) {
          settle();
          return;
        }
        // The shell may have left the layout (another window's PUT, a swap of the slot): the
        // close says only "gone". Look first; if it is gone, this pane is about to unmount.
        void recheck().then((present) => {
          // `socket !== null`: a click reconnected meanwhile.
          if (disposed || socket !== null || !present) return;
          settle();
        });
      };
    }

    reconnectRef.current = () => {
      clearTimeout(retryTimer);
      attempt = 0;
      setNotice(null);
      clearTimeout(startTimer);
      // A still-open socket (a click racing a retry) is dropped quietly.
      disarmFirstInput();
      if (socket !== null) {
        const old = socket;
        socket = null;
        old.close();
      }
      connect(true);
      term.focus();
    };

    const dataSub = term.onData((data) => {
      const action = decideInput({ replaying, exited }, data);
      if (action === 'restart') {
        // A restart that fails closes the socket with 1011: the reconnect
        // (click) attaches again and the server repeats `exited`, so this
        // optimistic flag cannot get stuck wrong.
        exited = false;
        send(RESTART_MESSAGE);
      } else if (action === 'send') {
        send(encodeInput(data));
      }
    });
    const binarySub = term.onBinary((data) => {
      if (decideInput({ replaying, exited }, '') === 'send') send(encodeBinaryInput(data));
    });
    const resizeSub = term.onResize(sendResize);

    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fitNow);
    });
    observer.observe(container);

    fitNow();
    // Not synchronously: React StrictMode mounts, cleans up and mounts again
    // at once, and a socket closed while still CONNECTING can be attached by
    // the server after the second one — which then gets replaced (4001).
    const holdStart = waitForClickRef.current;
    // Mounted after the slot was taken: say why, and let the click connect (`reconnectRef`).
    if (holdStart) setNotice({ kind: 'disconnected', disconnect: { kind: 'failed', reason: RELEASED_REASON } });
    const startTimer = setTimeout(() => {
      if (holdStart) return;
      const ready = whenReadyRef.current;
      if (ready === undefined) connect(false);
      // (a click on the notice may have connected meanwhile)
      else void ready().then(() => !started && connect(false));
    }, 0);
    if (focusedRef.current && (takeInitialFocusRef.current?.() ?? true)) term.focus();

    return () => {
      disposed = true;
      disarmFirstInput();
      clearTimeout(startTimer);
      clearTimeout(retryTimer);
      cancelAnimationFrame(frame);
      observer.disconnect();
      dataSub.dispose();
      binarySub.dispose();
      resizeSub.dispose();
      titleSub.dispose();
      prompt.dispose();
      overlappingInput.dispose();
      container.removeEventListener('focusin', handleFocusIn);
      socket?.close();
      socket = null;
      reconnectRef.current = null;
      termRef.current = null;
      term.dispose();
    };
  }, [sessionId, shellId, token]);

  // The focus moved here from the keys (or a new pane): the keyboard follows. Not while it is in
  // this pane already (a click), which would be a no-op.
  useEffect(() => {
    focusedRef.current = focused;
    const gained = focused && !prevFocused.current;
    prevFocused.current = focused;
    const container = containerRef.current;
    if (gained && container !== null && !container.contains(document.activeElement)) termRef.current?.focus();
  }, [focused]);

  // Light/dark switch: colors only, the shell is untouched.
  useEffect(() => {
    themeRef.current = theme;
    const term = termRef.current;
    // The colors read the app's tokens, which `applyTheme` has already
    // switched by the time `useTheme` reports the new theme.
    if (term !== null) term.options.theme = currentPalette(theme);
  }, [theme]);

  return (
    <div className={styles.view}>
      {notice !== null && <TerminalNotice state={notice} onAction={() => reconnectRef.current?.()} />}
      <div className={styles.terminal} ref={containerRef} />
    </div>
  );
}

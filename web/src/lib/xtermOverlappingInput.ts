import type { Terminal } from '@xterm/xterm';

// macOS の WebKit では、IME（英字モードを含む）によって `input` が `keydown` より先に届き、前のキーを離す前に
// 次のキーを打つと、xterm.js 6.0 が次のキーの `input` を重複として捨てる（`_keyDownSeen` が keyup まで立った
// まま。xterm.js #5887、未修正）。textarea の `keydown` の後、`setTimeout(…, 0)` で `_keyDownSeen` を下ろす。
//
// 二重に送らない根拠:
// - 同じタスクの `keypress` / `input`（ふつうの順序）の間は印が立ったままなので、今までどおり除かれる。
// - keyCode 229 の `keydown` では、xterm の CompositionHelper が textarea の差分を送るタイマーを先に積む
//   （xterm の listener は `term.open` で先に登録され、これは open の後に入れるので後に走る）。同じ遅延の
//   タイマーは積んだ順に走るので、`input` が差分のタイマーより前に来れば捨てられて差分が送り、回避のタイマー
//   より後に来れば `input` が送って差分は空になる。どちらでも 1 回。
// - `beforeinput` で下ろす案は差分と二重になるので採らなかった。
// - 変換中（`isComposing`）と、確定した文字を送り終えるまで（`_isSendingComposition`）は下ろさない。
// docs/design.md §27 / Issue #1150。#5887 が直った xterm に上げたら外す。
//
// `_keyDownSeen` と `_compositionHelper` は xterm の内部なので、`term._core` に boolean として無ければ何もしない。
interface XtermCoreInternals {
  _keyDownSeen?: unknown;
  _compositionHelper?: { isComposing?: unknown; _isSendingComposition?: unknown };
}

export function installOverlappingInputFix(term: Terminal): { dispose(): void } {
  const textarea = term.textarea;
  if (!textarea) return { dispose() {} };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    timer = undefined;
    const core = (term as unknown as { _core?: XtermCoreInternals })._core;
    if (!core || typeof core._keyDownSeen !== 'boolean') return;
    const helper = core._compositionHelper;
    if (helper?.isComposing === true || helper?._isSendingComposition === true) return;
    core._keyDownSeen = false;
  };
  const onKeyDown = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(release, 0);
  };
  textarea.addEventListener('keydown', onKeyDown, true);
  return {
    dispose: () => {
      textarea.removeEventListener('keydown', onKeyDown, true);
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

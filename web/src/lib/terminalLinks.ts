// Decides when a link in the terminal output is followed (docs/design.md §27
// "出力の中の URL", Issue #1495). Kept free of xterm so it stays out of the
// terminal chunk; `TerminalView.tsx` wires it to the web-links addon (plain
// URLs) and xterm's `linkHandler` (OSC 8 hyperlinks).

/** `follow` is `followExternalLink` (§17 "外部リンク"); injected for tests. */
export type FollowLink = (href: string) => void;

/**
 * The web-links addon's default `strictUrlRegex` with non-ASCII characters
 * also excluded, in the body and as the final character: the default lets
 * `（https://x.com/a）` and `https://x.com/aです` run on into the fullwidth
 * paren or the Japanese that follows.
 */
export const TERMINAL_URL_REGEX =
  /(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\^<>`\x80-\uffff]*[^\s"':,.!?{}|\\^~[\]`()<>\x80-\uffff]/;

/**
 * Follows `uri` only for a ⌘+click (`metaKey`, left button, first click of a
 * double click) on an http/https URL. A plain click does nothing: it would
 * fight text selection and mouse-driven TUIs.
 */
export function followTerminalLink(
  event: Pick<MouseEvent, 'metaKey' | 'button' | 'detail'>,
  uri: string,
  follow: FollowLink,
) {
  if (!event.metaKey || event.button !== 0 || event.detail > 1) return;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  follow(uri);
}

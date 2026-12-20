# serpiff for Claude Code

English | [日本語](README-ja.md)

A Claude Code mod (a function-hooks plugin) that lets a Claude Code session use
[serpiff](https://github.com/serpiff/serpiff), a local code review tool.

> The Claude Code mod API is in early access and may change between releases.

## What it does

- `/serpiff [<target>]` opens the serpiff Review (the Review-only page, with no Develop or other tabs) of
  a worktree, PR or branch in a browser. It runs `serp session add <target> --json` to get the session, then
  `serp session url <id> --type id --review-only` for the page's URL.
  - With no argument (or only whitespace), `<target>` is the session's working directory,
    so the current worktree is opened.
  - With an argument, it is trimmed and passed as one value: a PR (`#12`), a branch name,
    or `<base>...<head>`.
  - In a Develop worktree (one made by the serpiff app) with no argument, it opens the Review of the branch's
    open pull request. If there is none, nothing is opened and the output says so: the changes before a
    pull request are in Develop in the serpiff app. (With an argument, the target you typed is opened as is.)
  - Where it opens: in a Claude Desktop Code session, the browser pane is tried first (a new tab in Claude Desktop's built-in browser,
    available when the session has its `preview_start` tool), and the pane is then brought up beside the chat. If the pane
    cannot be shown, the sentence adds `If the browser pane is not shown, press Cmd+Shift+B.` (`Ctrl+Shift+B` on Windows);
    the tab is open by then, so the default browser is not used. If the pane does not open the tab within 15 seconds the
    default browser is used. Otherwise, or if the pane cannot be used, the OS's default
    browser (`open` on macOS, `rundll32 url.dll,FileProtocolHandler` on Windows, `xdg-open` on Linux and WSL).
    In the external browser a tab cannot be reused or closed, so every run opens another tab.
  - The URL contains serpiff's launch token, so it is never shown in the session; neither is it
    shown when opening fails.
- The command runs `serp` and the browser opener without a shell, so the argument is never interpreted as a command.
- The output is a sentence (`Opened the serpiff Review in the browser.` / `... in the browser pane.`), followed on the
  next line by what `serp session add` printed on stderr, if anything (for example, that an existing worktree was reused).
  Nothing is sent to the model. Other results: the no-PR notice above; `This serp is too old to print a session URL.`
  (serp older than 0.5.6); `serp did not print a URL to the local serpiff, so nothing was opened.`;
  `serp printed something this mod does not understand.`; `Could not open the browser: <reason>` (the opener could not start, exited non-zero or took more than 10 seconds, or the OS is not known);
  `serp exited with <code>` followed by its stderr (or stdout when stderr is empty) for any other non-zero exit;
  and `Could not run serp: <reason>` if `serp` cannot start or is still running after 60 seconds
  (30 seconds for `serp session url`). serp starts serpiff if it is not running.
- The prompt footer's mode labels (the dim text at the right end, beside `focus` and the like)
  show how far the review of the session's worktree has come, from
  `serp session status <cwd> --json` (10 second timeout, `<cwd>` read again each time):
  - `<label> · <files_viewed>/<files_total> (<viewed>/<total>) viewed` (e.g. `PR #42 · 12/30 (76/88) viewed`:
    12 of 30 files, 76 of 88 units such as declarations), in the same form when everything is Viewed
    (`PR #42 · 30/30 (88/88) viewed`), and `<label> · no changes` when there are none.
    `<label>` is `PR #<n>` for a PR session and the branch name for a branch session.
    It is added after the other modes (joined by ` & `), so it takes no extra line and has no warning mark.
    The label and `no changes` are dim like the other modes; the progress (`12/30 (76/88) viewed`) is the theme's
    `suggestion` color (blue), or `success` (green) when everything is Viewed, so they follow the light and dark themes.
    Only the terminal and desktop screens draw it, and the footer is drawn again only when the text changes.
  - It updates when the session starts, every 30 seconds, at the end of each turn of the main loop
    (not a subagent's), and right after `/serpiff`. Updates never hold anything back:
    the session start, the end of a turn and the output of `/serpiff` do not wait for `serp`.
  - Only one `serp session status` runs at a time. Requests that arrive during a run are folded into one more run after it.
  - If serpiff is not running, has no session for the worktree, or `serp` fails or times out, no mode is added.
    The mod never starts serpiff for this (`serp session status` does not), and keeps asking
    so the mode appears once a session exists.

- The mod's own texts (the footer's `viewed` / `no changes`, the `/serpiff` description and its sentences such as `Opened the serpiff Review in the browser.`,
  `serp exited with <code>` and `Could not run serp: <reason>`) follow serpiff's display language, English or Japanese.
  The language is read from the `language` field of the same `serp session status <cwd> --json` output
  (an unknown value is English), so it follows the app's language setting within 30 seconds or at the end of a turn;
  `/serpiff` is registered again with a description in the new language when it changes.
  When it cannot be read (serpiff is not running, `serp` fails, or an older `serp` without the field), the OS language is used
  (the first entry of `defaults read -g AppleLanguages`, asked once per load of the mod; Japanese if its language part is `ja`, as in `ja-JP`).
  The `<label>` (`PR #<n>` or the branch name), the argument hint and the output of `serp` itself are not translated.

## Examples

- `/serpiff` opens the Review of the current worktree (in a Develop worktree, of the branch's open pull request).
- `/serpiff #12` opens the Review of pull request #12.
- `/serpiff my-branch` opens the Review of the branch `my-branch`.

## What this mod runs and sends

The mod makes no network connections of its own, fetches nothing, and sends nothing out. The only commands it runs and
tools it calls are the ones below (commands are passed as an argument list, never through a shell). The `serp` commands
reach only the serpiff on your own computer (`127.0.0.1`).

- `serp session status <cwd> --json`, for the footer: when the session starts, every 30 seconds, at the end of each turn
  of the main loop, and right after `/serpiff`. It only reads, and does not start serpiff.
- Only when you type `/serpiff`: `serp session add <target> --json` (and, in a Develop worktree with no argument,
  `serp session add <target> --type pr --json`), then `serp session url <id> --type id --review-only`.
  `serp` starts serpiff if it is not running. If there is no session for the target yet, serpiff creates a review session
  (and, for a worktree path such as the default, registers its repository if it is not registered). To look up the pull request or create the session, serpiff
  itself may query GitHub with your own account and fetch with git.
- Only when you type `/serpiff`, to open the page: in a Claude Desktop Code session, the session's tools
  `mcp__Claude_Browser__preview_start` (opens the page in Claude Desktop's browser pane) and `mcp__ccd_view__show_pane`
  (brings the pane up); otherwise, or if the pane cannot be used, the OS's command for the default browser
  (`open` on macOS, `rundll32 url.dll,FileProtocolHandler` on Windows, `xdg-open` on Linux and WSL).
  The mod calls no other tool, and never calls one except when you type `/serpiff`.
- `defaults read -g AppleLanguages`, a macOS command (it fails on other OSes, and the texts are then in English), at most
  once per load of the mod, when serpiff's language is not yet known or cannot be read from `serp`, to choose between English
  and Japanese for the mod's texts.

The URL it opens points to the local serpiff and carries serpiff's launch token, which changes each time serpiff starts.
It goes only to your own browser or browser pane, and is not shown in the session. When it is opened in the OS's default
browser, the URL may stay in the browser's history. The serpiff app itself (not this mod) talks, among others, to GitHub
(with your own account to read pull requests and post reviews, and without it to check for new versions), to Anthropic when you use its
Claude features (through your own Claude Code), and to the distribution sites of language server packages; it has no
telemetry. See serpiff's [privacy policy](https://serpiff.com/legal/privacy) (in Japanese).

## Where it has been checked

The terminal (CLI) and the Code sessions of Claude Desktop. Other places, such as the VS Code extension, have not been checked.

## Requirements

- `serp` on the `PATH` of the Claude Code session. It starts serpiff if it is not running.
- Claude Code 2.1.346 or later (the mod uses `$.session.info`, `$.tool.list` and `$.tool.call`).
- serp 0.5.6 or later for `/serpiff` (the first release with `serp session url`; an older `serp` makes it say so).
  serp 0.1.3 or later for the progress mode (the first release with `serp session status`). With an older `serp`
  the mode is not shown.
- For the texts to follow serpiff's language (the footer and `/serpiff` both), a `serp` whose
  `session status --json` prints `language`; with an older one the OS language is used.
- A CLI session (the mod runs `serp` with `$.process.run`, which is available there only). It also runs in the Code
  sessions of Claude Desktop (checked with Claude Code 2.1.353), where the browser pane is used.

## Install

In a Claude Code terminal session, run:

```
/plugin install serpiff --marketplace serpiff/claude-plugin
```

Answer `y` when asked whether to add the marketplace, then choose a scope (the default is user).

## Developing

To load the mod from a checkout, for one run:

```sh
claude --plugin-dir <path-to-this-folder>
```

For every session (the value is an absolute path, `~` allowed; separate several with the OS path
separator, `:` on macOS and Linux), set `CLAUDE_CODE_PLUGIN_DIRS` in the `env` of `~/.claude/settings.json` (this also loads it in Claude Desktop):

```json
{
  "env": {
    "CLAUDE_CODE_PLUGIN_DIRS": "<path-to-this-folder>"
  }
}
```

When an interactive session loads the mod with `--plugin-dir`, the engine writes type definitions to
`.claude-plugin/types/` and, since the mod has no `tsconfig.json`, a `tsconfig.json` that extends them.
Both are generated and listed in this folder's `.gitignore`.
Nothing is written by `-p` runs or by `claude plugin validate` / `claude plugin test`.

## Checks

```sh
claude plugin validate <path-to-this-folder>
claude plugin test <path-to-this-folder>
```

`tests/serpiff.test.ts` runs against the engine with `serp` replaced by a test hook.
Optionally, after an interactive session has loaded the mod with `--plugin-dir`
(which writes the type definitions), `tsc -p <path-to-this-folder>` type-checks it.

## Contact

You can send questions and bug reports to support@serpiff.com. Support is not promised ([License Agreement (Japanese)](https://serpiff.com/legal/eula), Article 10), and whether to reply is up to the provider. Requests about personal information are handled as the Privacy Policy provides.

Bug reports and feature requests can also be filed as [issues](https://github.com/serpiff/serpiff/issues) on serpiff/serpiff.

## License

MIT. See [`LICENSE`](LICENSE).

# serpiff for Orca

English | [日本語](README-ja.md)

An Orca plugin that opens the focused workspace as a
[serpiff](https://github.com/serpiff/serpiff) Review (a local code review tool) in an Orca browser tab, beside your terminal.

> Works only on Macs with Apple Silicon (serpiff itself runs only there).
>
> The Orca plugin API is young and may change between releases. Orca 1.4.258 is the version whose CLI and plugin checks
> (`validate`, `test`, `check`) this plugin was verified against; it has not been tried in a running Orca.

## What it does

- The command palette entry `serpiff: Review this workspace` and the `serpiff` item in the status bar open the
  workspace that Orca shows, as a serpiff Review, in a browser tab of that workspace.
- What it opens, by running `serp session add <workspace path> --json`:
  - a pull request that is open for the branch: the PR's session. One exception: a workspace that was opened before its
    PR existed has a branch session, and it stays the branch session after the PR is created (a Develop worktree is
    different: it opens the PR once there is one);
  - no PR, and not a Develop branch: the branch's session;
  - a Develop worktree where no open PR was found: nothing is opened. A dialog
    shows a notice instead (the changes before a pull request are in Develop in the serpiff app), with the reason
    `serp` gave. This also happens when GitHub could not be asked, so the notice does not say that there is no PR.
- If a Develop worktree has no open PR found but its Review tab from before is still there, that tab is shown again (with `serp`'s reason) instead of the notice. No new tab is created.
- If `serp` printed a note on a successful run (for example, that the pull request could not be looked up), it is added
  to the command's result as `serp said: …`. No dialog is shown for it.

- The tab shows only the Review (`only=review`): no switch to Develop. The serpiff app's own windows are not changed;
  if serpiff is not running, `serp` starts it without a window (its Dock icon still shows).
- Run the command again and it closes the Review tab it opened (a split tab closes its pane too; open it again and the Review
  comes back at the place you were reading). It closes only when the remembered tab is still there, still on the same
  serpiff, was the last browser tab you used, and the page itself says it may go. It does not close, and switches to the tab
  instead, when the page has input that is not sent or an open dialog (the page says so), and it does not close a full-width tab unless
  the page had the focus just before (the command palette takes the focus away, so from there it usually switches). With an older serpiff
  whose page cannot answer, it switches as before. Closing does not ask `serp` anything.
- One tab per workspace. When it is not closed, the command switches to that tab (the page is not reloaded, so
  your reading position stays; if the session to open is a different one from last time, the tab is navigated to it, unless the old one has unsent text). The tab is reloaded only when its page is no longer connected to this serpiff (serpiff restarted, a load error, or another session with no unsent text); before reloading, the plugin asks the page, so a page that is still connected, or has input that is not sent while connected, is kept (Orca stops an idle plugin worker, which forgets what it loaded, so this is not decided from memory).
  A closed tab, or a tab that went to another site, is not reused: a new one opens.
- Opening twice at the same time (for one workspace) opens once. Other workspaces are not held back.
- Only workspaces on this Mac are supported (not SSH or remote workspaces).
- Orca cuts a plugin command off after 30 seconds and that cannot be changed, so the command gives up after 25 seconds in all,
  and does not start creating a tab with less than 5 seconds left (it would be cut off before the tab is remembered).
  The dialog is started within about a second, so it can still be shown after the 25 seconds are used up.
  If the serpiff app is slow to start, run the command again after a moment.

## Where failures and notices appear

Orca (1.4.258 and 1.4.311) shows nothing of what a plugin command returns or throws when it is run from the command palette or
the status bar (a thrown error always becomes "could not run the plugin command"); only a command run from the plugin's page in
Settings shows its text. So the plugin shows a failure (no `serp`, a `serp` error, a timeout, a workspace on a detached HEAD, …)
or a notice (no PR in a Develop worktree) in a macOS dialog, with the workspace's name on its first line. The dialog comes to the
front, closes with `OK`, and closes itself after 5 minutes. The command does not wait for it to close. It is not shown when the
Review was opened, switched to or reloaded, when the command was cancelled, or when an open for the same workspace is already in
progress. A new dialog replaces the one still open from before.

- When `serp` cannot be found, the dialog has a `Copy install command` button. Only pressing it puts the install command on the
  clipboard; the command is never run.
- For a workspace on a detached HEAD, if `serp` fails with exit 1, the dialog says to run the command in a workspace that has a
  branch, with `serp`'s reason.
- If the dialog cannot be shown (not macOS, or `osascript` failed to start), a notice is returned as the command's result and a
  failure is thrown, as the text for the Settings page.

## Setting

`How to open the Review tab` (Settings, under the plugin): `Split right` (default) or `Full-width tab`. A tab keeps the mode it was opened with; a change applies to the next one.

## Requirements

- `orca` on the `PATH` that Orca's plugin worker gets from your login shell.
- `serp`: if it is not on that PATH, the plugin runs the `serp` inside `/Applications/serpiff.app` (only that folder is
  checked; PATH first, the app second, and only when the PATH one is not found). So no PATH setup is needed when serpiff is
  installed in `/Applications`, as the installer does. If you put it somewhere else, put `serp` on the PATH.
- If `serp` is not found, the dialog offers to copy the install command below (it never runs it).
- serpiff 0.5.6 or later (its `serp` has `serp session url`). With an older `serp` the plugin asks you to update serpiff.
  `serp` starts the serpiff app if it is not running; the command's 25 seconds include that wait.
- A Mac with Apple Silicon. Where `serp` is missing on another OS, the command only says so (no install command).
- Orca 1.4.258 or later (the version whose CLI arguments were checked; older ones were not).

## Install

First install serpiff itself (it goes to `/Applications`, and `serp` is also linked at `~/.local/bin/serp`; the PATH is not needed for this plugin). You need the GitHub CLI, logged in:

```sh
gh release download -R serpiff/serpiff -p install.sh -O - | sh
```

Then install the plugin. Orca does not come with the community catalog, so add it once and then install from it. You can also install straight from the repository, without the catalog.

In the Orca app:

1. Open Settings, then Plugins, then Add marketplace. Enter the URL `https://github.com/stablyai/orca-community-plugins.git` and the Ref `main`. This is needed only once.
2. Search for `serpiff` and click Install.

The plugin's page is <https://orca.dev/plugins/serpiff/orca-plugin>. Its "Open in Orca" link is `orca://plugins/serpiff.serpiff?catalog=community` (add the catalog first, step 1). The page shows "Community · unreviewed" and "Full access": the plugin has not been reviewed by anyone at Orca (community plugins pass only Orca's validator and the orca.dev plugin directory's safety checks), and it runs code with your user's access (see Access below).

From a terminal, add the catalog once:

```sh
orca plugin catalog add stablyai/orca-community-plugins
```

This stops with `approval_required` (exit code 3) until you run it again with `--approve <fingerprint>` for that URL and branch: adding a catalog lets Orca install and auto-update plugins from the repositories it lists. After that, `orca plugin install serpiff.serpiff` installs from the catalog.

Or install straight from the repository, with no catalog:

```sh
orca plugin install serpiff/orca-plugin
```

Orca shows what the plugin is granted and asks you to approve it. In a terminal, `orca plugin install` stops with exit code 3 for a plugin that runs code, prints what it would be granted and the exact command to run again with `--approve <fingerprint>`; check the list, then run that command yourself.

## Updates

A plugin installed from the catalog (from the Orca app, or with `orca plugin install serpiff.serpiff`) is updated automatically. One installed straight from the repository (`orca plugin install serpiff/orca-plugin`) is updated with `orca plugin update --all` (or `orca plugin update <plugin-key>`). An update that asks for more (new capabilities, a higher execution level, new commands, shortcuts or panels) stops until you approve it again (`orca plugin update` exits with code 3 and prints the `--approve` command), and the version that was running keeps running.

## Access

- `execution: trusted-worker`: the worker runs in a Node.js process with your user's access. It runs only `serp`, `orca` and, to show the dialog, `/usr/bin/osascript` (all without a
  shell), and nothing else. The dialog's text is passed to `osascript` as arguments, never put into its script.
- `storage:own`: the id and the origin (host and port) of each workspace's tab. The token is never stored.
- `settings:own`: the opening mode above.
- No other capability, no network access of its own.

The serpiff URL holds a start token. It goes only to `orca tab create` / `orca goto` (as an argument), never to
an error message, the log or storage.

## Messages are in English

Orca's plugin manifest has one language, so the command's title, the setting, the dialog and the messages are in English.

## Development

This repository is a copy of the plugin's source, made for each release from a private repository; pull requests are not accepted here.

To try this folder in Orca (for development only), run in a clone of this repository:

```sh
orca plugin dev load .
```

Checks, run in this folder:

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
```

`orca plugin types .` writes the type definitions to `.orca/` (generated; ignored by Git).
Then `tsc -p .` type-checks the plugin.
The tests run the real worker with `serp` and `orca` replaced by a script.

## Changes

See [`CHANGELOG.md`](CHANGELOG.md).

## Contact

You can send questions and bug reports to support@serpiff.com. Support is not promised ([License Agreement (Japanese)](https://serpiff.com/legal/eula), Article 10), and whether to reply is up to the provider. Requests about personal information are handled as the Privacy Policy provides.

- [License Agreement (Japanese)](https://serpiff.com/legal/eula)
- [Privacy Policy (Japanese)](https://serpiff.com/legal/privacy)

## License

MIT. See [`LICENSE`](LICENSE).

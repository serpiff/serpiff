# Changelog

User-facing changes to serpiff, listed by version. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

English | [日本語](https://github.com/serpiff/serpiff/blob/main/CHANGELOG-ja.md)

## [0.7.2] - 2026-12-27

### Added

- The footer now shows what a language server is doing next to the language's name, such as building dependencies or indexing (C# and Kotlin still only say "starting"). Press the name to open a list of the files whose call marks are being worked out or are waiting, and choose one to go to it
- When a file's call marks are not there yet, the file header now says why, to the right of the file name: waiting for the language server to get ready, waiting its turn (with its place in the queue), or in progress (such as "8/23")

### Changed

- Call marks are now worked out two files at a time for each language server, instead of a little of every file at once. Files away from the screen are left for later
- When a file header runs out of room, it now hides items that are only for reading, such as badges and counts, and keeps the buttons and the Viewed checkbox

### Fixed

- In a narrow file header, the `generated` badge could overlap the counts, and the Viewed checkbox could end up past the right edge where it could not be pressed
- Opening or closing a peek stacked four or more levels deep could move the row you acted on off the screen. The code of the previous declaration could also show for a moment right after opening
- When marking or unmarking a declaration as Viewed also changed the file's Viewed state, a folded file could open for a moment (or, when unmarking, an open one could fold)

## [0.7.1] - 2026-12-21

### Added

- On Windows, you can now install serpiff by running `gh release download -R serpiff/serpiff -p install.ps1 -O - | Out-String | iex` in PowerShell. It downloads the latest installer, checks its digest and starts it. Every release from now on comes with the Windows build

### Changed

- In the "Connect from phone" dialog, "Add a device" can no longer be pressed while tailscale serve is not running, because a phone cannot reach the app then. Stopping it with "Stop forwarding" also invalidates the pairing code on screen. A code on screen can now be withdrawn with "Cancel"

### Fixed

- A repository whose origin uses a Host alias from `~/.ssh/config` (such as `git@github-alias:owner/repo.git`) was rejected with "not a github remote" when adding it or running `serp session add`. If the alias points to github.com, it is now treated as a GitHub remote
- Closing the code right after pairing could make the next code show "added" by mistake. Codes the server had invalidated (five wrong attempts, a stop in another window, and so on) also stayed on screen until they expired; they now show that the code can no longer be used

## [0.7.0] - 2026-12-20

### Added

- Added experimental support for Windows (Windows 11 on x64). Install it with `serpiff_0.7.0_x64-setup.exe` from [Releases](https://github.com/serpiff/serpiff/releases). Administrator rights are not needed. The installer is not code-signed, so on the first run choose "More info" and then "Run anyway" in the SmartScreen warning. Some features are not available on Windows, including staying in the background after the window is closed, opening at login, a second window, keeping the computer awake, and the Orca plugin. Some versions may come without a Windows build
- In the Claude chat box, pressing `↑` with the caret at the start now brings back what you sent in that conversation, newest first. `↓` goes back toward the newest and finally to your draft
- When the tool used to install a language server (go, npm, rustup, cargo, dotnet or uv) is not on PATH, its row on the Setup screen now names the missing tool and links to the page on how to install it. The ⚠ list of the diff now shows this guidance when two or more languages are missing too

### Changed

- The Claude Code mod is now distributed from [serpiff/claude-plugin](https://github.com/serpiff/claude-plugin). Install it with `/plugin install serpiff --marketplace serpiff/claude-plugin`. The previous `--marketplace serpiff/serpiff` no longer works
- Wording on the screen that said "Mac" now says "computer"

### Fixed

- On the Setup screen, pressing "Re-check" after installing a missing tool left the guidance in place instead of changing it to "Install…"
- When a tool used to install a language server was on PATH but its version check failed, serpiff said it was not found. It now offers "Install…", and shows the reason if the tool does not work
- A trailing line break left in GitHub error messages could push the closing parenthesis alone onto the next line
- In Calls for C and C++, with clangd 20, the callees of a declaration could come with line positions that belong to another file

## [0.6.0] - 2026-12-20

### Added

- When a kotlin-lsp build has expired and no longer starts, the ⚠ list of the diff now shows "kotlin-lsp has expired", and the Kotlin row of the Setup screen shows "Expired (version)". On macOS you can copy the command that updates it with Homebrew, and a link to the download page is shown too

### Changed

- The source of each released version is now published on [serpiff/serpiff](https://github.com/serpiff/serpiff) under the MIT license. Releases are distributed from that repository too

### Fixed

- In Kotlin, a body whose closing `}` was on the same line as its last member (such as `class C { val x = 1 }`) could not be parsed, and the whole file became a single unit. The Kotlin grammar was replaced, which also makes splitting declarations, picking up calls, and keyword highlighting more accurate
- When the receiver of a Kotlin extension function or property had an annotation, the annotation was included in the declaration's name (`fun @receiver:Ann String.q()` is now `String.q`)
- In a top-level call in `.kts`, when the content of a raw string (`"""…"""`) as the first argument ended with `"`, that `"` was dropped from the name
- When a language server returned a path that goes through a symbolic link, definition targets and Calls rows could be treated as files outside the worktree and could not be opened in the diff

## [0.5.7] - 2026-12-19

### Fixed

- In the app launched from Finder, the Tailscale row of the dialog for connecting from a phone showed the error "could not read the output of tailscale status" and could not read Tailscale's state. Reading Tailscale's state and running and stopping serve now work from the app too. When Tailscale's output cannot be read, the error message includes the head of that output

## [0.5.6] - 2026-12-18

### Added

- Added the Orca plugin "serpiff Review for Orca". It opens the workspace you are viewing in Orca as a serpiff Review in an Orca browser tab. See the README in `integrations/orca` in the repository for how to install it
- Added `serp session url <target>`. It prints the URL that opens a session in the browser (`--review-only` shows only Review). The URL may contain serpiff's access token, so do not share it
- Running `serp` with `SERPIFF_START_HIDDEN=1` now starts the serpiff app without showing a window

### Fixed

- While the OS considered itself offline, loading file diffs and other data stayed stuck, and writes such as comments stayed sending. serpiff runs on this Mac, so it now fetches and writes regardless of what the OS says
- When the thread or comment you were replying to or editing disappeared on a refetch, or when you folded the file or hid it with `h`, the draft's editor vanished from the screen and other `+` buttons stopped working. Drafts in files renamed to a distant place now show too
- If the editor was hidden or rebuilt while sending, or you moved to Commits or another session, the error of a failed send could be missing, a successful send could leave the draft behind so it could be sent again, or the result could apply to another session's draft. Sends in the Conversation panel are fixed the same way
- If a reply or edit editor was rebuilt while you were typing, the focus could be lost and the following keys could act as shortcuts
- The draft's editor was not shown while the diff since last Viewed was loading
- When the head moved while the Develop diff was open, the draft kept in Review was not marked as refreshed by the head move
- While moving to a draft after `+` and similar actions, scrolling yourself could still be pulled back afterwards
- If another window switched or closed the Review session while you were in Develop mode, the previous session's view and dialogs remained when you returned to Review
- When the Develop diff showed the same session as Review, returning to Review did not tell you the head had moved
- Moving to Develop while Party Snake played after approving showed the question about closing the session on the Develop screen
- The confirmation for a PR action (Close and others) in the Details panel stayed open when an open request from the CLI arrived
- When the app was started without a window, such as at login, and consent was needed, the consent screen stayed hidden
- In Unified on the narrow Review-only view, Shift+clicking a context line in the single line-number column reselected one line on the right instead of extending the left selection

## [0.5.5] - 2026-12-17

### Added

- You can now write comments and questions on the lines of a peek card, just like in the diff itself. In cards for files that are part of the diff, `+` appears on changed lines and the 3 lines around them. Selecting multiple lines and Suggest change work too, and comments and questions already on those lines appear inside the card. If you close a card with an unfinished draft, the draft moves to the same line in the diff
- The bottom left of the Develop list now also has the Chrome extension button (the puzzle piece)

### Changed

- The Chrome extension can now be installed from the Chrome Web Store. The puzzle-piece button and Help > Chrome Extension open its store page. If you loaded the extension from a folder before, remove that one in `chrome://extensions` first (keeping both shows the buttons twice)
- In Japanese, the checkbox in the dialog shown after approving now says "delete the session" instead of "also delete the session"

### Fixed

- When opening from the Chrome extension and elsewhere, loading displays such as `Opening…` and `Loading session…` no longer appear in the mode that is not being opened

## [0.5.4] - 2026-12-14

### Fixed

- Claude in Chrome now connects in serpiff's chats, so Claude can use the tools that operate Chrome

## [0.5.3] - 2026-12-14

### Added

- The sidebar's Files tree has a new input for filtering by path. It also matches directory names and the old path of renamed files. `/` moves to the input, Enter goes to the first match, and Esc clears it

### Fixed

- Opening a PR that changes more than 1,000 files no longer freezes the screen for a long time on every action
- Right after a fast scroll stopped, a file that finished loading could change height and shift the content below it

## [0.5.2] - 2026-12-13

### Added

- The top of the Develop list has a new `Chats` section. You can casually start and throw away Claude chats that belong to no repository with `+`. A chat is named from its first message, and the row's "…" menu has `Rename`, `Open folder` and `Delete`. Each chat runs in `~/serpiff/chats/<number>/` and starts with the `Opus` model, `Manual` mode and `Medium` effort
- The `Chats`, `Bots` and worktree sections of the Develop list can now be folded by their headings. While a section is folded, its heading shows the count and the strongest mark

### Changed

- The bottom left of the Develop list now shows the button for connecting from a phone to the right of the feedback button

### Fixed

- When Develop was open in two browser tabs, creating a bot or chat in one tab cleared the selection in both tabs

## [0.5.1] - 2026-12-13

### Added

- The Develop list now shows repositories and worktrees as cards. You can reorder them by dragging or with ⌥↑/⌥↓, and the order is saved. `serp worktree list` follows the same order
- Develop's Changes has a new `Files` range. You can open and read every file in the worktree from a tree, including files that are not in the diff
- You can write "notes for Claude" on lines of Develop's diffs and full files. The `Send to Claude` button in the band sends the collected notes to the selected chat as one message. A note shows `Lines changed` when its lines change after you wrote it
- The sidebar and Develop's right-hand menu can now be resized while they are shown overlapping (as a card)

### Changed

- The minimum width of Develop's chat is now 400px instead of 480px. When the center is narrow, the band's notes and buttons wrap onto a second line
- Choosing a range in Develop's band, or switching to Changes, now switches the right-hand menu to the Files section even when another section (such as Calls) is open
- The License Agreement is now in its 6th edition and the Privacy Policy in its 5th, fixing wording left over from making serpiff free. You are asked to agree again the first time you start the app after updating

### Fixed

- When an unsent note draft could not be shown on the current screen, the `+` on other lines did nothing. The band now shows a line about it, with `Show` to go to where it was written and `Discard` to throw it away
- Full-file notes on files whose declarations can't be read (such as a Makefile) were always marked `Lines changed` in the list, even when the lines had not changed

## [0.5.0] - 2026-12-12

### Changed

- serpiff is now completely free. The Free/Paid split, the monthly limit of 20, the purchase prompts and the license key are gone, and serpiff no longer talks to Polar. The window title is always `serpiff`, and the footer's `Free · N/20`, the `serpiff ▸ License` menu item and `Help ▸ Legal Notice` have been removed. A stored license key is deleted at startup
- The License Agreement is now in its 5th edition and the Privacy Policy in its 4th. You are asked to agree again the first time you start the app after updating
- The Reviewers request dialog and the Details dialogs Add assignees, Add labels and Add to projects now apply the checked items even when closed without the submit button (✕, Escape or a click on the backdrop). Enter now means "decide and close", and checks are toggled with Space or a click

## [0.4.22] - 2026-12-10

### Changed

- The app now saves its display settings (theme, color-vision palette, diff signs, whitespace display, diff layout, hide Viewed, rendered view, rendered SVG view, ⌘Enter to send) directly in its database. A change in one window shows up in the other windows right away. Your existing settings carry over. Browsers keep saving them in the browser as before

### Fixed

- After switching a declaration to `from base`, marking it Viewed with a Viewed pattern, through the GitHub Viewed import or from another window made it open in `from base` again at the next change. Viewed marks from another window take effect once this window reads Changes again

## [0.4.21] - 2026-12-10

### Added

- Claude chats now keep running across app updates (Update Now). Responses in progress, pending permission requests, unanswered AskUserQuestion prompts and background tasks carry on as they were
- Files without declaration units (YAML, JSON, TOML, shell scripts and so on) now show the diff since they were last marked Viewed when they have changed since then. `from base` switches back to the previous view
- In AskUserQuestion in Claude chats, pressing Enter in the Other field now does the same as Next or Answer. Confirming IME input does not trigger it

### Changed

- The per-declaration UI (checks per function) is now always shown. The setting that turned it off, the `{}` header button and the `d` key have been removed
- serpiff is now less likely to use up the GitHub API rate limit. Requests for unchanged data are sent in a form that does not count against the limit, and polling pauses when the limit is close

### Fixed

- In the default-branch row in Develop, switching the clone to another branch did not show the PR mark for that branch

## [0.4.20] - 2026-12-09

### Added

- The worktree list in Develop can now be folded per repository by clicking the repository heading. Folded repositories stay folded after restarting the app. A folded heading shows the number of worktrees and Claude's most urgent mark (waiting for permission, bell, responding). A repository opens automatically when you start creating a worktree in it, bring in an existing worktree, or open one from outside

### Fixed

- After a declaration was marked Viewed, deleting a declaration the pull request had not changed in a later push left it Viewed. Declarations removed from head now lose Viewed and open. Viewed marks set before this version on declarations that were not in head are cleared once on the next push

## [0.4.19] - 2026-12-06

### Fixed

- When an old function's body was moved into a new function, or a function was deleted right after a changed one, the new function's range line could break up and short lines without a checkbox appeared on the scattered deleted rows. Rows paired as unchanged across declarations are now split into deletions and additions and grouped by declaration. As a result, moved lines show as deletions and additions, and the `+N -M` counts may differ from GitHub

## [0.4.18] - 2026-12-05

### Added

- Terminal shells now survive app updates (Update Now). Running commands, their output (up to the last 256 KiB), the tab and split layout, and whether the terminal panel is open all carry on. Quitting with ⌘Q still stops the shells, as before
- URLs and hyperlinks (OSC 8) in terminal output can now be opened with ⌘+click. A plain click does not open them. Full-width brackets and Japanese characters right after a URL are not treated as part of it

## [0.4.17] - 2026-12-04

### Added

- You can now use Develop from your phone while away. Read the Claude conversations in the worktrees running on your Mac and ask for more (send, Stop, permission cards, new conversations, switching conversations, choosing the model, mode and effort). You can also read Changes. Any device paired after turning on connections from your phone can use it, with no separate setting. The terminal, creating and deleting worktrees, bots, attachments, voice input and rewind are not shown on the phone
- Develop now also works on screens narrower than 800px, switching between the list, the conversation and Changes full screen
- A button for reporting bugs and requesting features now sits on the left rail in Review and at the bottom left of the worktree list in Develop. It opens GitHub's issue form in your browser with only the serpiff version, the macOS version and how serpiff was launched filled in
- The button that keeps your Mac awake (☕) now also appears in Review's footer and on the screen shown when a pull request's session cannot be opened

### Changed

- Double circles (◎) on call marks are now all shown in blue (the info colour), so they are easier to tell apart from the grey dot for not viewed. For "no changed implementations" through an interface whose declaration is outside the diff, the tooltip now says "Outside the diff"

## [0.4.16] - 2026-12-04

### Added

- You can now use Review in serpiff on your own Mac from your phone while away, over Tailscale. Reading diffs, Viewed, comments, submitting reviews, peeks and language server features all work. Turn on accepting connections with the phone button at the bottom of the left rail in Review or from "Connect from phone…" in settings, start forwarding with "Run tailscale serve" in the dialog, and pair your phone with the QR code and code from "Add a device". You can revoke paired devices from the list in the dialog. Actions that run commands on the Mac, such as Develop, chat and repository management, are not shown on the phone
- In a browser narrower than 800px, Review now uses a layout for phones. From the "+ Open a PR" sheet you can search pull requests and create Review sessions
- The web UI is now a PWA, so you can add it to the home screen of a phone or iPad and open it from there
- serpiff can now notify a paired phone of review requests to you, CI failing or passing on your pull requests, and other people's comments and reviews on your pull requests. Turn it on from "⋯" → "Notifications…" on the phone and choose which events to receive. Tapping a notification opens that pull request in Review
- Develop's chat now shows the time under messages. Your own messages are formatted as Markdown, the same as Claude's

### Changed

- When a peek card's header scrolls off the top, it now sticks right below the file header. While reading a long card you can see which declaration you are in and press Viewed or × where you are
- Opening a peek no longer scrolls. On close, the original row is aligned right below the header only when it is off screen
- Double circles (◎) on call marks whose jump target is outside the diff are now shown in blue (the info colour). Double circles for "no implementation changed" through an interface now have a faint double circle stacked behind them

### Fixed

- While the app showed Review and Develop in two windows, the consent screen and first-run guide, the "Opening" notice and the auto-run when creating a Viewed pattern appeared in both windows. They now appear in one window only

## [0.4.15] - 2026-12-02

### Changed

- The Free plan's limit on new sessions (private pull requests and local branches) is back to 20 a month, up from 5. The reminder now shows every 3 sessions. The EULA moves to its 4th edition for this, so the app asks for your consent on the next launch
- Removed the `Open in Orca` button from the header and the `Open in Orca` item from the Session menu. To develop with Claude in a worktree, use Develop mode. Opening serpiff from Orca's "Open in app" still works

### Fixed

- When a rebase or a merge from main changed a Viewed declaration only on the main side, the declaration got a `!`. It now stays Viewed when the pull request's side has not changed. The `from viewed` diff shows the main-side lines as context and gives their count in its header

## [0.4.14] - 2026-12-02

### Added

- The app can now show Review and Develop in two separate windows at once. Open the second one from `Open Develop in New Window` / `Open Review in New Window` in the Window menu, or with the button right of the mode toggle. While both are open, each window keeps its mode, and actions that go to the other mode open in the other window. If you quit with both open, the next launch opens both again

### Changed

- The app's message and confirmation dialogs (update notices, confirmations such as deleting, and failures exporting the Chrome extension or of `Open at Login`) now appear inside the window instead of as OS dialogs

### Fixed

- A pull request merged after its head was rewritten on GitHub (Update branch, a stack rebase and so on) lost its `Merged #N` mark on the Develop worktree. The mark now stays while the worktree's head does not move

## [0.4.13] - 2026-12-01

### Added

- Bots can now have an avatar. Pick one of 10 glyphs on one of 8 tile colors, or use your own image (its middle square is cropped). Choose it when you create a bot or from `Edit…` in a bot row's … menu; it shows in the Bots list, the chat header and the bell list. `Rename` is now `Edit…`

### Fixed

- While following a pull request was paused because new commits arrived during a review, it was unclear why line comments could not be sent. The editor now says to Refresh to comment, and the `New commits` row in the ⚠ list has a `Refresh` button
- When the base branch moved later (for example in a stacked PR), the merge-base was not recomputed and the base's changes stayed in the diff. The diff is now updated when the base moves, even if the head does not

## [0.4.12] - 2026-11-29

### Added

- When Claude asks you questions (AskUserQuestion) in the Claude chat, you can now answer them in the chat. The questions appear one at a time in place of the composer; pick an option, write your own under Other, or decline to answer. A half-written message is kept, and your answers stay in the timeline

## [0.4.11] - 2026-11-29

### Added

- Added voice input to the Claude chat composer. Record with the microphone button or ⌘⇧Space, and on-device Whisper turns your speech into text at the cursor. The model is downloaded the first time you use it. Choose the language (auto, English, Japanese) in the settings
- Bots can now be woken by GitHub events: a review requested from you, CI failing or passing on your open PRs, and comments or reviews from others. Set them up from `GitHub…` in a bot row's … menu
- A bot's memory is now tidied every day. From `Memory…` you can view and edit `SOUL.md` and the memory files, and see the tidy history and undo it
- Bots can now look around read-only and suggest next steps. Choose how often in `Look around…`; put a suggestion into the composer to ask for it, or dismiss it
- The settings can now be opened from Develop mode, with the gear in the header or `,`
- Added a button (☕) to Develop's footer that keeps the Mac from idle sleep
- Files whose language their extension does not tell, such as `go.mod`, `Makefile`, `Dockerfile`, `CMakeLists.txt` and `justfile`, are now syntax highlighted

### Fixed

- While a dialog (such as rewinding a conversation) was open, the App's single-key shortcuts still worked and moved the screen behind it
- A run that ended after a bot's conversation was forgotten put an unread mark on the bot's row

## [0.4.10] - 2026-11-28

### Added

- Added bots: ongoing Claude chats that belong to no repository worktree, each with its own folder (`~/serpiff/bots/<name>/`) holding its role (`SOUL.md`) and memory (`MEMORY.md`). Create and open them from the Bots section in Develop
- Bots can now be woken at times you set and sent a message. Scheduled runs never ask for permission: they refuse anything not allowed, and stop after 10 minutes; a schedule turns off after 5 failures in a row
- When a worktree conversation a bot started with `serp worktree add … --prompt-file` stops, the bot is now woken and handed that conversation's last message as its report
- Added `Clone from URL` to the repository dialog. Enter a URL or `owner/name`, and serpiff runs `git clone` and then adds the repository
- Develop can now open a repository with no commits (right after `git init`, or a clone of an empty repository)
- You can now delete a repository from its heading in the Develop list

## [0.4.9] - 2026-11-28

### Added

- In Review's function call marks, calls whose callee has not changed (a declaration outside the diff, an unchanged declaration, or a call through an interface whose implementations are unchanged) now show a gray double circle. The file header shows when call marks are loading or cannot be shown

### Changed

- Opening or closing a peek now aligns the line it was opened from right under the header

### Fixed

- After rewinding a conversation in the Claude chat, later turns ran with a different name instead of the model you chose (such as `opus[1m]`)

## [0.4.8] - 2026-11-26

### Added

- In the Claude chat, you can now choose the effort (Low, Medium, High, xHigh, Max) right next to the model in the input box. The default is Medium, and the choice is hidden for models that do not support effort. `serp worktree add` and `serp worktree chat` also take `--effort`
- When a PR is part of a GitHub stack, the Review and Develop headers now show a chip with its position in the stack. Clicking it lists every entry of the stack, from which you can open the stack's page or move to another entry
- The Claude chat now shows a button at the bottom right that takes you to the end while you are scrolled away from it. Sending a message also takes you to the end

### Changed

- Links to external pages are now consistently blue (the merge dialog, the purchase terms, the GitHub link in check details, and more)

### Fixed

- In the Claude chat, the model, mode and effort in the input box showed the previous conversation's values from starting a conversation until its first reply
- When the Claude chat's area changed height (opening or closing the terminal, the input box growing or shrinking, resizing the window, and so on), the position shown at its bottom edge shifted
- When the Claude chat was hidden while following the end and the conversation went on meanwhile, it did not show the end when it reappeared

## [0.4.7] - 2026-11-25

### Added

- In Review, peek cards opened on a declaration in a file that is part of the diff now show the same function call marks as the diff itself. Cmd+clicking a call through an interface whose mark sums up its implementations opens the implementations inside cards too

### Changed

- Label search (Add labels in Details, and Label in the PR picker) now lists candidates by how well their names match what you typed: exact, then prefix, then substring matches

### Fixed

- In repositories with many matching labels, label search could leave out the label whose name is exactly what you typed
- When a peek card switched to another declaration, a click still waiting from before the switch could open a peek you did not click

## [0.4.6] - 2026-11-22

### Added

- In the Review diff, a function call on a changed line now has a round mark right after its name showing the callee's state (added or changed in this PR, and whether it is Viewed). Supported languages: Go, TypeScript, JavaScript, Python, Rust, C#, Java, C, C++, Kotlin, Swift and Perl
- The mark on a call through an interface now sums up the state of its implementations. Cmd+clicking such a call opens the implementations instead of the interface declaration
- Each row in the definition / implementation list now starts with the call mark, and rows with a mark are listed first
- The Claude chat now lets you follow sub-agents' progress and contents
- Typing `/` at the start of the Claude chat's message box now suggests skills and commands
- Artifacts can now be used in the Claude chat
- After a Quit, chats that were responding, waiting for permission or running background tasks can be picked and resumed at the next start
- The headers of Develop and of the screen with no session selected now have a … menu with `Setup…` and `Keyboard shortcuts`
- The Review footer now shows `🔔 N`, counting the Develop list's bells (finished responses) and permission requests

### Changed

- While an open request from the CLI or the Chrome extension is processed, the window no longer blocks; the header shows `Opening…` instead
- The confirmation dialogs for the PR actions in Details (Close, Reopen, Convert to draft, Ready for review) now close as soon as they are sent
- While a question is being answered, you can keep typing in the follow-up box and choose the model
- Every dialog that can be closed now shows a ✕ at the top right
- In Review's new session form, confirming a PR number in the picker now moves focus to Create

### Fixed

- Viewed on files without declaration units (yaml, json, sql, etc.) was cleared when a rebase or a merge from main changed only lines unrelated to the PR
- In C / C++, calls to functions whose body alone changed got no mark when the definition was answered with the header
- Call marks could be missing when the language server answered slowly on a busy machine
- The Merge dialog opened in Develop showed `Delete worktree…` while the Setup screen was covering Develop
- Every language server's error output was logged under the name gopls

## [0.4.5] - 2026-11-20

### Added

- The Chrome extension now has two buttons, R (open in Review) and D (open in Develop). D opens the Develop worktree of the PR's branch if there is one, and otherwise opens the New worktree dialog for that PR
- In the dialog that adds review requests, an empty input shows up to five people and Teams you recently requested from serpiff under `Recent`
- When you go Review → Develop → Review, the diff scrolls back to where you were before switching

### Changed

- Creating a worktree with New worktree in Develop now closes the dialog at once and creates it in the background. The row being created is shown faded with `Creating…`
- The Details dialogs (Reviewers, Assignees, Labels, Projects, Status, Milestone and Lock) close as soon as you submit, and the write to GitHub continues in the background. A failure is shown in that section with Retry
- The chat composer is now one frame holding attachments, model, mode, send key, and the send and stop buttons. The send key is chosen from a dropdown: "Enter to send" or "⌘+Enter to send"
- Close session in the "…" menu of a Develop row is now also offered when the worktree has only one chat. On the last chat, the row stays and the conversation ends, starting a new one
- In the Develop list, deleting a worktree is offered only in the "…" menu of the worktree's first row
- In the Develop list, the row button that adds a session has a new icon, so it is easy to tell apart from the `+` that creates a worktree

### Fixed

- After going Review → Develop → Review, part of the diff could be left undrawn, showing only the background colour
- The automatic viewed-pattern run right after creating a PR session also counted files already marked Viewed on GitHub as files to mark
- In the Develop list, the "…" menu of the row just above a row being deleted was drawn with the deleting row overlapping it
- After deleting a Develop worktree's directory by hand, creating one for the same branch with New worktree said the session was already in Review, although it was a Develop session

## [0.4.4] - 2026-11-19

### Added

- The Develop screen can show the diff of a worktree's local work (uncommitted changes, staged changes and new files)
- In the Develop list, a row whose PR conflicts with its base shows a yellow ▲ mark
- Repository headings in the Develop list show the owner's avatar. Hovering a heading shows a `+` that creates a worktree

### Changed

- The diff since the last Viewed now also folds unchanged lines, so a few changed lines in a large function are easier to read
- Deleting a Develop worktree now runs in the background after the dialog closes. Even with a large worktree, you can work with other rows without waiting for the deletion to finish
- A chat started with a skill (such as `/issue-flow 1171`) is named as soon as the message is sent, without waiting for the response
- In the Develop list, the bell on a chat whose response finished uses the same colour as the waiting-for-permission mark
- The failing Checks mark is now an ✕ without a circle, so it is easier to tell apart from the PR's closed mark
- The Set milestone and Set status dialogs in Details show that the choice is being sent after you pick it

### Fixed

- A worktree created from a PR in the New worktree dialog was not shown as a PR worktree right after creation
- In the search inputs of the Details and Reviewers dialogs, the Enter that confirms IME conversion was also handled as a dialog action
- In Details' Projects rows, a long Status name did not fit within the sidebar width. Names that do not fit are now truncated at the end
- In Details' Projects rows, the position and text size of Status differed between rows where it can be changed and rows where it cannot. There is now also a gap between the colour dot and the value

## [0.4.3] - 2026-11-18

### Added

- The Develop screen now shows the PR's Details, Conversations and Checks sections on the right, with a merge entry in the header, so you can follow the PR and merge it without switching to Review. The merge dialog can switch between draft and ready for review
- The Develop header has an "Open in Review" button that opens the current worktree's session in Review mode
- When the app restarts for an update, Develop chats that were responding or waiting for permission resume where they left off after launch
- In the Develop list, a chat whose Claude response finished while nobody was watching shows a bell mark. Opening it clears the mark
- A branch session in Review now switches to the PR session automatically when a PR opens for that branch (when there are unpushed commits and similar cases, you still switch from the notice as before)

### Changed

- Drafts in the Claude chat input (text and attachments) are kept when you move between worktrees, conversations or right panel tabs. The text is also kept across app restarts
- "End chat" now ends the conversation and switches to a new one. You can pick the ended conversation from the list to continue it
- A chat started with a skill (such as `/issue-flow 1171`) is named after the skill

### Fixed

- When part of a worktree's path later became a symbolic link, the Develop chat lost its link to the Claude Code conversation after a restart
- A chat opened again after a restart no longer stays named "New session"
- In a worktree with unpushed commits, a warning said the worktree was behind even when it was only ahead of the PR's head. Being ahead is now shown as a notice
- On macOS 14.5 and similar, Japanese text in the built-in terminal was garbled
- In the Reviewers section, state labels on rows with and without an action did not line up on the right

## [0.4.2] - 2026-11-17

### Added

- PR rows in the session list show the Checks result (failing ✕, pending, success ✓). It appears on PR session rows in Review and next to the PR state in the Develop list
- URLs (http and https) in Claude chat messages are now links you can click to open
- Code blocks in the Claude chat (including Question answers) have a copy button

### Changed

- The Claude chat input sends on Enter. Check "⌘+Enter to send" below the input to send only on ⌘+Enter

### Fixed

- In the Claude chat, when Claude Code was not logged in or the plan could not be used, the error stayed on screen while the chat kept running, and logging in again did not bring it back. The chat now shows guidance and a "Log in in terminal" button, and after logging in you can continue the conversation
- In the terminal, Japanese text sometimes appeared as code point notation, and the second character was sometimes dropped when typing quickly
- Text fields no longer capitalize the start of lines or autocorrect words because of macOS settings
- In one-line code blocks, the scrollbar no longer covers the text, so you can select it by dragging
- In the rendered Markdown view, the `!` on sections changed after Viewed is no longer clipped on one-line headings

## [0.4.1] - 2026-11-17

### Added

- In the Develop mode, when a worktree's branch has a PR, its number and state (open, draft, merged or closed) appear next to the branch name. Clicking the badge in the header opens the PR on GitHub
- You can move a session open in Review (a PR or a branch) to the Develop mode as the same session (`Open in Develop` in the header)
- The Develop mode's footer also shows the review-request chip (`✉ N`). A session opened from its dialog opens in the Review mode

### Changed

- The Develop mode's `New worktree` now takes a single `Branch` input. It tells an existing worktree, a local branch, a branch only on `origin/` and a PR given as `#<number>` apart, and creates or opens a worktree from it. `serp worktree add <branch>` in the CLI follows the same rules and uses an existing branch when you pass one
- The header's back and forward (`<` `>`) and `?` buttons are gone, and `Viewed patterns` (`✓`) and `Open in Develop` are now buttons. The `[` `]` keys still work
- The "…" menu now ends with `Setup…` and `Keyboard shortcuts`. The `?` list shows only the shortcuts
- Range lines are drawn only for units with a checkbox. When a unit continues across an "unchanged blocks" row, the line runs through that row without a break

## [0.4.0] - 2026-11-15

### Added

- A new Develop mode. Create a worktree on a new branch (by default under `~/serpiff/workspaces`) and develop with the Claude chat at the center. You can run several chats in parallel in one worktree, and open a terminal with a shell in the selected worktree. You can also register a repository from within the Develop mode. The footer shows your Claude plan's usage (5h, weekly and so on) and the time until it resets
- A new `serp worktree` command in the CLI. `add`, `list`, `open` and `remove` create, list, open and remove the Develop mode's worktrees, and `chat` (or `add --prompt-file`) starts Claude with a first message without opening the window
- In the Claude chat, the `↺` on one of your messages rewinds to just before it: the conversation and code, the conversation only, or the code only
- You can attach images, PDFs and text files to your messages in the Claude chat, with the attach button, drag and drop, or ⌘V (an image on the clipboard)
- When the app restarts, it returns to where you left off (the session or worktree you had open, the theme, widths, view settings and so on)

### Changed

- While a repository is being deleted, the session list shows a spinner and "Deleting…", and its rows cannot be clicked

### Fixed

- On macOS, closing the window while in full screen left a black screen
- In dialogs such as the Free plan notice, the button on the left could slide under the buttons on the right and be cut off
- In the Claude chat, stopping a conversation from another window while it was starting left the reconnected window showing it as running

## [0.3.12] - 2026-11-11

### Added

- serpiff now tells you when an installed language server has a newer version, and can update it after you approve. The Setup list shows the new version with Update…, and Check for updates checks right away. When the diff has files in that language, the ⚠ in the footer shows a notice too (Later hides it until the next launch). The automatic check runs once a day and can be turned off with Check for language server updates in the settings

### Changed

- The privacy policy is now version 3. It adds checking language server versions and contacting their distributors when installing or updating them. On the next launch, serpiff asks you to agree to version 3

## [0.3.11] - 2026-11-11

### Fixed

- Zooming in or out became slow after every file of a PR with many files had loaded
- When zoomed in, a gap could open between a pinned file header and the header bar, letting diff lines show through
- When zoomed in, the running indicator for Checks on the left rail could spin off-center
- In a Japanese environment, hover and Calls in C# files could take a long time to become available. C# hover text is now shown in English

## [0.3.10] - 2026-11-09

### Added

- Details now has Development, Notifications, Participants and Lock conversation sections. You can see the issues linked to the PR, subscribe to or unsubscribe from its notifications, see its participants, and lock or unlock the conversation. When the token lacks the `notifications` scope, it shows the command to add it
- In Details, the Add labels dialog can now create a label the repository does not have yet and add it to the PR
- The app's View menu now has Actual Size (⌘0), Zoom In (⌘+) and Zoom Out (⌘-). The zoom goes from 75% to 200% in steps and is kept for the next launch
- The Chrome extension now ships inside the app. The app writes the extension to a folder on every launch, and Help > Show Chrome Extension in Finder or the puzzle-piece button on the left rail shows that folder and the steps to load it in Chrome

### Fixed

- In a narrow window, moving to a file with many long wrapped lines could crash the page with an error

## [0.3.9] - 2026-11-09

### Added

- The Reviewers section of the sidebar is now Details, with Assignees, Labels and Milestone sections below Reviewers. You can see and add, remove or change the PR's assignees, labels and milestone from serpiff
- Details now has a Projects section. It shows the Projects the PR is in with their Status, and lets you add the PR to a project, remove it, and change its Status. When the token lacks the `project` scope, it shows the command to add it

### Fixed

- On a big diff, opening, closing and typing in the Conversation and CheckRun pop-outs was slow
- After closing a dialog or the Conversation pop-out opened with the mouse, focus did not return to the button that was clicked
- In Details and Reviewers, making changes in quick succession could leave a removed label or similar on screen until the next refresh (60 seconds)

## [0.3.8] - 2026-11-06

### Fixed

- In the Markdown rendered view, the part before the first heading (such as front matter) could not be folded. It now folds with ▾ like a section and reads `header · N ブロック` when folded. Files without headings now get the sticky bar too

## [0.3.7] - 2026-11-04

### Added

- While waiting for the language server, the clicked identifier now shows a moving dotted underline (when there is no answer within 200ms)
- When peek, implementation, jump or ⌥+click has no result, the reason (still starting, `No definition found`, and so on) is now shown in a bubble at the clicked position instead of a toast at the bottom right

### Changed

- Cmd+click, ⌥+click and similar clicks on a word inside a keyword, string or comment now do nothing instead of asking the language server
- Go methods are now labeled as Go method expressions, `func (*Server).Handle`, instead of `method Server.Handle`

### Fixed

- A comment inside a Go receiver type or package clause broke the method or package name. Methods that had the broken name lose their Viewed mark once
- On lines with emoji or similar characters before a word, hover, peek and Usages answered for a different word

## [0.3.6] - 2026-11-02

### Added

- When a diff's hidden-lines row (`⋯ N lines hidden`) falls inside a declaration, its left edge now shows the declaration's name (`func Foo` in Go), so you can tell which function or method the changes after the hidden lines belong to

### Fixed

- Setting Viewed from the checkbox on a stuck file header or a declaration's sticky bar left the folded row above the top of the screen. It now scrolls back to where the folded row is visible
- In the Comments and ✦ Questions tabs below a diff line, pressing ← →, Home or End while a draft with text was open elsewhere left focus on a tab that was not selected. Focus now stays on the selected tab

## [0.3.5] - 2026-10-29

### Added

- In the sidebar's Conversations, a review's card now shows the line-comment and file-comment threads that the review started. You can expand, reply to, resolve and edit them in place, and clicking `path:line` jumps to the thread in the diff. Threads with replies and resolved threads are shown collapsed
- Question cards now have "Post as comment", which opens a line-comment draft at the same position with the memo and the question and answer as its body. Sending it removes the question

### Changed

- Below a diff line, "Comments" and "✦ Questions" tabs now appear whenever there is at least one comment or question (even when one side has none). A new draft's editor is also placed inside those tabs
- In the sidebar's Conversations, the description and each item are now separated as cards
- Buttons, text inputs, selects, checkboxes, tabs, small labels, and error and hint text now look and behave the same across the app. Tabs can also be moved between with ← →, Home and End
- In the review requests dialog, the dot marking a new request moved to the avatar's top right

### Fixed

- When the auto-run of Viewed patterns showed its confirm dialog, you had to wait before Apply became clickable
- Focus rings were cut off or hidden on the search bar's `Aa` and `.*`, on panel-heading buttons, and on buttons in the popovers opened from the notice list

## [0.3.4] - 2026-10-28

### Added

- Two new ways to reach the setting that creates sessions automatically from review requests. The bottom of the review requests dialog now has a checkbox for each registered repository that you can toggle in place (shown even when there are no requests). The header's gear menu now ends with "Repository settings…", which opens the settings of the session's repository

### Changed

- Creating a session for a PR now makes fewer fetches and GitHub calls, so it is faster. For PRs with a review request, the head and base are fetched ahead of time while polling, so their sessions are created right away
- Popovers opened from the header (Settings, the "…" menu, the ⚠ notice list, and others) now close and look the same way. Settings and the menu no longer run off the screen in a short window, and open upward when there is no room below. Pressing Escape in a nested popover closes only the inner one

### Fixed

- In the Unified view of a rendered diff, adding or removing rows (such as expanding or collapsing a file) had become slow (since 0.3.3)

## [0.3.3] - 2026-10-28

### Added

- A right panel beside the diff, holding a Claude chat. When closed it keeps a slim column of icons (a rail) to open it from. It runs your local `claude` in the session's worktree, and you can switch the model and mode, answer tool permission requests, and load past conversations
- The in-app terminal can now open several shells per session, in tabs that can be split side by side. Its toggle moved to the right of the footer

### Changed

- The left sidebar now keeps a slim column of icons (a rail) when closed, and opens one panel at a time. The header button that toggled the sidebar is gone; open panels from the rail. Suggestions and Questions moved to the right panel
- Dialogs now share the same header and ✕ button, and handle keys and focus the same way across the app
- Dragging a selection in the Split view now copies only the side where the selection starts (as in GitHub's Split view). Copying from the Unified view no longer includes line numbers and markers

### Fixed

- In Go, files with syntax errors confined to function bodies (such as Go 1.26's `new(expr)`) fell back to a whole-file view instead of being split into declarations
- In the Markdown Split view, the center line shifted when switching between rendered and raw
- The Claude chat could not find past conversations in worktrees with long paths
- Reconnecting the Claude chat dropped the permission cards you had already answered. Quickly changing the model or mode twice could also leave the display out of sync with the actual state
- When pop-outs or dialogs were stacked, acting on the dialog on top (Escape, a click, or picking an emoji candidate) could also close the pop-out or popover beneath it
- While a pop-out was open, a dialog opened inside the sidebar card could stay hidden yet take keys; the card is now dimmed and inert while covered
- Pressing `u` while dragging a column border half-applied the Split / Unified switch; it is now ignored during the drag

## [0.3.2] - 2026-10-26

### Changed

- Peeking from a type's name (such as a TypeScript class) now shows the whole type declaration, including its methods, not just the declaration line and fields. In TypeScript, peeking from `new Counter()` now opens the class card instead of a list of two definitions (the class and its constructor)
- Text buttons now look and line up the same way across the app. Primary buttons share one tinted style, and button order, sizes, and the busy state (a small spinner before the label) are consistent. Buttons that open a step to confirm before running now end with "…"

### Fixed

- Peeking from the name of a class with no fields showed only the `class C {` line in the card

## [0.3.1] - 2026-10-25

### Changed

- Line breaks inside a comment paragraph are now shown as line breaks, as on GitHub (previously they were joined into one line with a space)

### Fixed

- Reopening a Viewed file with the ▾ in its file header now also opens its changed declarations
- Pressing Tab inside a dialog could move focus out of the dialog when macOS "Keyboard navigation" was off
- When dialogs were stacked, Tab, Escape, and shortcuts could reach a dialog behind the front one, and focus could be lost after one closed. The Orca error dialog now also takes focus correctly when it opens during the loading overlay
- The bottom of the focus ring on the Close button in the What's New dialog shown after an update could be cut off

## [0.3.0] - 2026-10-22

### Added

- Paid licenses are now on sale (¥500 a month or ¥3,000 a year). The buy button in the license dialog, the Free plan notice, and the monthly limit notice opens the checkout. After buying, `Manage subscription` lets you manage payments and registered devices. The buy button on the website works too

### Changed

- The app icon shown on macOS versions before macOS 26 now looks the same as the macOS 26 icon

### Fixed

- In the merge dialog, the Cancel button could wrap and overflow after choosing a merge method

## [0.2.8] - 2026-10-22

### Added

- The Callers panel is now Usages: besides the callers of functions and methods, it shows where types, constants, variables, and fields are used. The heading shows the count
- Option+click on an identifier in the diff, in peek cards, or in the full file view makes it the root of Usages
- In Unity projects, C# hover, peek, and Calls now resolve types in other files. serpiff provides the `.csproj` itself when the one the Unity editor generates is missing. When the matching Unity version is not found, a warning in the header says so

### Changed

- Child rows in the Calls and Usages trees always open as a peek, whether inside or outside the diff. The opened row highlights where the call or use is

### Fixed

- The key path on collapsed YAML rows could go wrong after multi-line strings, quoted values, flows (`[…]` and `{…}`), or values after `---`
- Switching back to the window refreshed its contents only the first time it got focus
- Pressing Esc while converting Japanese input in the branch picker closed the picker

## [0.2.7] - 2026-10-21

### Added

- Sessions can now be created automatically for pull requests where your review is requested. Turn it on under "Review requests" in the repository settings (off by default). When a managed worktree is free, it is prepared and the setup script runs, so you can start reading as soon as you open the session. Sessions you never opened are cleaned up when the request goes away
- Cmd+Option+click peeks the implementations of an interface method and the like. Add Shift to jump to the implementation. It works in the diff, in peek cards, and in the full file view
- The pull request picker can search with GitHub's search syntax (such as `is:open author:@me`). It also has menus for author, label, assignee, reviews, state, and sort, plus buttons for common filters. Closed or merged pull requests and other people's pull requests that are not listed can be picked without knowing their numbers
- In YAML diffs, the collapsed rows show the path of the keys around the rows below them (such as `spec.template.spec.containers[0]`). When a single line deep in the tree changes, you can tell which key it is under
- After the app updates and relaunches, it shows the changes in that version once (starting with updates from this version)

### Changed

- The server now refreshes the review request list periodically, even when no window is open
- Rows in the pull request picker show labels, closed and merged marks, and the review status
- The hover hint now mentions how to peek implementations

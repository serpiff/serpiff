<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://serpiff.com/img/readme/serpiff-wordmark-dark-glass.png">
  <img src="https://serpiff.com/img/readme/serpiff-wordmark-light-glass.png" alt="serpiff" width="295">
</picture>

English | [日本語](https://github.com/serpiff/serpiff/blob/main/README-ja.md)

A tool for efficiently reviewing GitHub pull requests locally. It lets you read through pull requests and local branches declaration by declaration, such as functions and types.

- Download and how to use: <https://serpiff.com/en/>
- Release files: [Releases](https://github.com/serpiff/serpiff/releases/latest)

This repository holds the source code of serpiff for each released version. Development happens in a separate repository, so the history here is one commit per version. The downloads (Releases) and the Chrome extension (`integrations/chrome/`) are also published from here. The source of the Claude Code mod is in `integrations/claude-code/`, and the mod itself is published from [serpiff/claude-plugin](https://github.com/serpiff/claude-plugin).

## Install

serpiff is for Macs with Apple silicon (macOS 27.0 or later) and PCs with Windows 11 on x64. `git` and `gh` must be installed and on your PATH, and you must be logged in with `gh auth login`.

On macOS, run the following command in a terminal.

```
gh release download -R serpiff/serpiff -p install.sh -O - | sh
```

On Windows, run the following command in PowerShell.

```
gh release download -R serpiff/serpiff -p install.ps1 -O - | Out-String | iex
```

For more, including how to install the dmg manually on macOS, see [serpiff.com](https://serpiff.com/en/#install). You can also download the Windows installer (`serpiff_<version>_x64-setup.exe`) from [Releases](https://github.com/serpiff/serpiff/releases/latest). It is not code-signed, so if a SmartScreen warning appears, choose "More info" and then "Run anyway".

## The name

**serpiff** blends *serpit* (Latin for "it creeps") and *diff*. Like the logo, it stands for a snake.

## The logo

The Japanese proverb *hebi ni niramareta kaeru* (蛇に睨まれた蛙) describes a frog frozen under a snake's glare. In serpiff's logo, the S-shaped snake glares at a diff (one removed line, one added line) instead of a frog. It stands for the reviewer's gaze: nothing in the diff slips past.

## Features

### Viewed per declaration

On GitHub, Viewed works per file. serpiff goes finer. In Go, each changed declaration (function, method, type and so on) has its own Viewed checkbox, and in Markdown each changed section does. Check one and the declaration folds into a single line. Once every changed declaration in a file is Viewed, the whole file folds away.

<kbd>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://serpiff.com/img/readme/viewed-dark.gif">
  <img src="https://serpiff.com/img/readme/viewed-light.gif" alt="Marking Greet, titleCase and Farewell as Viewed: each one folds, then the whole file folds">
</picture>
</kbd>

### Review while following the flow

Ctrl+click (Cmd+click on macOS) a call to open its definition right below that line (a peek). Inside a peek you can open the next call, and the next, as deep as the code goes. Each peek of a changed declaration has its own Viewed checkbox. Checking it closes that peek and any Viewed levels around it, stepping you back out to the level you still need to read.

<kbd>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://serpiff.com/img/readme/peek-dark.gif">
  <img src="https://serpiff.com/img/readme/peek-light.gif" alt="Cmd+clicking Greet, titleCase and splitWords opens three nested peeks; marking each one Viewed closes it">
</picture>
</kbd>

### Read Markdown as rendered

Markdown file diffs are compared block by block as a rendered document instead of as raw source. You can comment right in the rendered view, on a paragraph, a list item, a table row or a line of code. You can mark each section Viewed, and switch to the source whenever you need the exact lines.

<kbd>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://serpiff.com/img/readme/markdown-dark.gif">
  <img src="https://serpiff.com/img/readme/markdown-light.gif" alt="Adding a comment in a rendered Markdown diff and opening it">
</picture>
</kbd>

### Indentation changes that stay readable

Wrap code in a new block and GitHub shows every line inside it as removed and re-added, even though only the wrapping lines actually changed. serpiff matches lines by their content with leading whitespace stripped, so only the lines that were truly added, removed or changed are highlighted green or red. Lines that only got reindented show up dimmed, with a mark for every space (`·`) or tab (`→`) of indent gained or lost. Only the presentation changes. Reindented lines still count as changes, stay in view and still need to be marked Viewed.

<kbd>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://serpiff.com/img/readme/indent-dark.png">
  <img src="https://serpiff.com/img/readme/indent-light.png" alt="A diff wrapping a component's markup in a new div and conditional. Only the new lines and an h2-to-h3 change are green, while the lines in between that only got reindented are dimmed with marks for the added indent">
</picture>
</kbd>

### Always see only what is new

When a later push changes a declaration you already marked Viewed, serpiff flags it with `!` and opens it as the diff from what you viewed to what is there now, not the whole diff against the base again. A heading row marks the left side as the version you viewed and the right as now. Lines you already read stay uncolored, and only what changed since then is highlighted, including lines that were removed. This doesn't depend on Git history. serpiff saves the declaration's own text the moment you mark it Viewed, so the diff since then still shows up even if a force push, rebase or squash later erases the commit that was there when you viewed it. The `from viewed` / `from base` switch takes a declaration back to the full diff against the base, and the `s` key switches every flagged declaration at once.

<kbd>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://serpiff.com/img/readme/since-viewed-dark.gif">
  <img src="https://serpiff.com/img/readme/since-viewed-light.gif" alt="Load and the file's import header, each headed Since last viewed, with the version you viewed on the left and now on the right. The import switch stays on from viewed throughout, showing log swapped for fmt since it was viewed. Load's switch toggles between from viewed (only what changed since viewing is colored: the removed log.Printf line and the read error rewritten as fmt.Errorf) and from base (the full diff against the base, also coloring the data = normalize(data) line). normalize and parse stay Viewed and folded since that push didn't touch them">
</picture>
</kbd>

### Compare Storybook

When a diff includes a Storybook story file, or the component paired with one (`Button.tsx` with `Button.stories.tsx`), that file's header gets a `▶ Stories` toggle. Turn it on to open a panel below the diff with each story's base and head rendered side by side. You can see how a change to props or markup altered the appearance while reading the code that caused it. Building a story runs the pull request's own code, so it only happens for a trusted session (your own pull requests, local branches, external worktrees, or one you trusted explicitly). Otherwise the panel first asks you to trust the session.

<kbd>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://serpiff.com/img/readme/storybook-dark.png">
  <img src="https://serpiff.com/img/readme/storybook-light.png" alt="A diff of Button.stories.tsx (Primary's args changed) with its Stories panel open below, showing Primary and Secondary base and head side by side, and every head button restyled by a Button.tsx change">
</picture>
</kbd>

### Ask Claude about a line

Switch a line comment box to the Question tab to ask your local `claude` about that line or range. The answer shows up in a card right below the line, starting with the conclusion, and you can keep asking follow-ups in the same thread. Claude gets the pull request's title and description plus the file's diff and full text, so most questions about a change get answered without leaving the diff. Questions and answers stay in serpiff and are never posted to GitHub.

<kbd>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://serpiff.com/img/readme/questions-dark.png">
  <img src="https://serpiff.com/img/readme/questions-light.png" alt="A question asked on Farewell's return line in greet.go, how it differs from Bye and whether the two should share code, with Claude's answer in a card right below the line">
</picture>
</kbd>

### Let Claude review, then keep what you agree with

Run Suggestions and your local `claude` reviews the diff. Its line comments appear as cards right below the lines they are about, and the built-in review prompts ask Claude to tag each one with how much it matters. Nothing goes to GitHub on its own. Accept a suggestion to add it to your pending review (edit it first if you like), or Deny it to set it aside (you can restore it later). As always, the review is published only when you submit it.

<kbd>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://serpiff.com/img/readme/suggestions-dark.png">
  <img src="https://serpiff.com/img/readme/suggestions-light.png" alt="Claude's suggestions shown as cards below the lines they are about, each with Deny, Edit and Accept buttons">
</picture>
</kbd>

### Go from review to fix with Claude

Found something to fix while reviewing? Press Open in Develop in the Review header (the button with the D), and serpiff switches to Develop mode and opens the worktree on the pull request's branch. If there is none yet, the New worktree dialog opens with the pull request filled in, so creating one takes a single click. Tell Claude what to change in the chat in the middle, and it edits the files in that worktree. You can also create a worktree on a new branch with New worktree (the + above the list) and give Claude its instructions there. Your worktrees are listed on the left, so you can switch between them and keep several pieces of work going.

<kbd>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://serpiff.com/img/readme/develop-dark.png">
  <img src="https://serpiff.com/img/readme/develop-light.png" alt="Develop mode with the worktrees listed on the left and a Claude chat in the middle, where Claude has changed Farewell in greet.go to reuse Bye">
</picture>
</kbd>

## Supported languages

Files in these languages are split into declarations (sections for Markdown), each with its own Viewed checkbox. Hover docs, peeks and the Calls tree come from the language server in the table.

| Language   | Extensions                         | Language server             | Needs trust |
| ---------- | ---------------------------------- | --------------------------- | ----------- |
| C / C++    | `.c`, `.cpp`, `.cc`, `.hpp`, `.h`  | clangd                      | Yes         |
| C#         | `.cs`                              | roslyn-language-server      | Yes         |
| Go         | `.go`                              | gopls                       | No          |
| Java       | `.java`                            | jdtls                       | Yes         |
| JavaScript | `.js`, `.jsx`, `.mjs`, `.cjs`      | tsc (TypeScript 7, `--lsp`) | No          |
| Kotlin     | `.kt`, `.kts`                      | kotlin-lsp                  | Yes         |
| Markdown   | `.md`, `.markdown`                 | —                           | —           |
| Perl       | `.pl`, `.pm`, `.t`, `.PL`, `.psgi` | perl-lsp                    | No          |
| Python     | `.py`, `.pyi`                      | ty                          | No          |
| Rust       | `.rs`                              | rust-analyzer               | Yes         |
| Swift      | `.swift`                           | sourcekit-lsp               | Yes         |
| TypeScript | `.ts`, `.mts`, `.cts`, `.tsx`      | tsc (TypeScript 7, `--lsp`) | No          |

A language that needs trust starts its language server only for a trusted session (your own pull requests, local branches, external worktrees, or one you trusted explicitly), because starting it can already run the pull request's code. That means MSBuild files, NuGet restore, analyzers and source generators for C#, the full clang front end parsing the sources and headers for C and C++, the Gradle or Maven build for Java, the Gradle build for Kotlin, build scripts and proc macros for Rust, and `Package.swift`, macros and build plugins for Swift.

C and C++ also need a `compile_commands.json` (from CMake, Meson, Bear and so on) in the worktree or in the original repository. serpiff never generates one, and says how to make one when it is missing.

> [!NOTE]
> The images and animations above may not match the latest version.

## Claude Code mod

Run `/serpiff` in a Claude Code session to open the serpiff Review of a worktree or a pull request in your browser. `/serpiff` needs serpiff 0.5.6 or later. The prompt footer shows how far the review of the session's worktree has come, as the number of Viewed items. The progress display needs serpiff 0.1.3 or later. Install the mod by running the following command in Claude Code.

```
/plugin install serpiff --marketplace serpiff/claude-plugin
```

When asked whether to add the marketplace, answer `y`, then choose a scope. For more, see [the README of serpiff/claude-plugin](https://github.com/serpiff/claude-plugin/blob/main/README.md).

## Chrome extension

On a GitHub pull request page, you can open that pull request in serpiff from the toolbar button or from the R (Review) and D (Develop) buttons in the header (on pull request lists, the buttons at the right end of each row). It needs serpiff 0.3.10 or later (0.4.5 or later for D; older versions open in Review). Install it from the [Chrome Web Store](https://chromewebstore.google.com/detail/serpiff/khijmbpipkbnfnceldibbgmdbolkchnj). If you loaded the extension from a folder before, remove that one in `chrome://extensions` first. The source is published as `integrations/chrome/` in this repository. For more, see [`integrations/chrome/README.md`](https://github.com/serpiff/serpiff/blob/main/integrations/chrome/README.md).

## Orca plugin

From Orca's command palette or status bar, you can open the workspace you are viewing as a serpiff Review in an Orca browser tab, beside the terminal. It needs serpiff 0.5.6 or later. It is available only on macOS. Orca does not come with the community catalog, so add it once (Settings, Plugins, Add marketplace, URL `https://github.com/stablyai/orca-community-plugins.git`, Ref `main`) then search for `serpiff` and install it (page: [orca.dev](https://orca.dev/plugins/serpiff/orca-plugin)). Or install without the catalog with `orca plugin install serpiff/orca-plugin`. For more, see the README of [serpiff/orca-plugin](https://github.com/serpiff/orca-plugin).

## Contact

You can send questions and bug reports to support@serpiff.com. Support is not promised ([License Agreement (Japanese)](https://serpiff.com/legal/eula), Article 10), and whether to reply is up to the provider. Requests about personal information are handled as the Privacy Policy provides.

## License

serpiff is MIT licensed ([LICENSE](https://github.com/serpiff/serpiff/blob/main/LICENSE)). The name and logo of serpiff are not covered by the MIT License, and you may not use them on a modified version in a way that makes it look like something the provider offers. The distributed app is also covered by the [License Agreement (Japanese)](https://serpiff.com/legal/eula).

## Contributing

Pull requests are not accepted. Please send bug reports and requests as issues.

- [License Agreement (Japanese)](https://serpiff.com/legal/eula)
- [Privacy Policy (Japanese)](https://serpiff.com/legal/privacy)
